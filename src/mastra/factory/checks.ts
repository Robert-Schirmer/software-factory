import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Workspace } from '@mastra/core/workspace';
import { NPM_PACKAGE_NAME } from '../schemas';
import { runCommand, tail } from './process';

export type CheckResult = { name: string; command: string; ok: boolean; output: string };

/**
 * Installs dependencies from the lockfile. Runs as step code with network
 * (the builder's sandbox has none). package.json and package-lock.json are
 * protected files: they only change through the template, a reviewed MR, or
 * libraries an approved plan adds (addDependencies). Packages' install scripts
 * never run, so a package can't execute code on the factory machine while
 * installing.
 */
const INSTALL_MARKER = 'node_modules/.factory-lockfile-sha256';

function lockfileHash(siteDir: string): string | null {
  const lockfile = join(siteDir, 'package-lock.json');
  return existsSync(lockfile) ? createHash('sha256').update(readFileSync(lockfile)).digest('hex') : null;
}

/** True when node_modules was installed by the factory from the current package-lock.json. */
export function dependenciesUpToDate(siteDir: string): boolean {
  const hash = lockfileHash(siteDir);
  const marker = join(siteDir, INSTALL_MARKER);
  return hash !== null && existsSync(marker) && readFileSync(marker, 'utf8').trim() === hash;
}

export async function installDependencies(siteDir: string): Promise<CheckResult> {
  // Reinstalling takes most of a quick iteration; skip it when the lockfile hasn't changed.
  if (dependenciesUpToDate(siteDir)) {
    return { name: 'install', command: 'npm ci', ok: true, output: 'Up to date (package-lock.json unchanged); skipped.' };
  }
  const result = await runCommand('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: siteDir, timeoutMs: 600_000, env: npmEnv() });
  const ok = result.code === 0;
  if (ok) markInstalled(siteDir);
  return { name: 'install', command: 'npm ci', ok, output: tail(`${result.stdout}\n${result.stderr}`) };
}

const npmEnv = () => ({
  HOME: process.env.HOME ?? tmpdir(),
  npm_config_cache: join(tmpdir(), 'software-factory-npm-cache'),
  npm_config_update_notifier: 'false',
});

function markInstalled(siteDir: string) {
  const hash = lockfileHash(siteDir);
  if (hash) writeFileSync(join(siteDir, INSTALL_MARKER), hash);
}

/**
 * Adds libraries an approved plan lists: the latest version from the npm
 * registry, pinned exactly in package.json and package-lock.json, without
 * install scripts. Names are checked again here, so only registry packages
 * are installed (no versions, URLs, git or file specs).
 */
export async function addDependencies(siteDir: string, dependencies: { name: string }[]): Promise<void> {
  if (dependencies.length === 0) return;
  const names = dependencies.map(dependency => dependency.name);
  const invalid = names.filter(name => !NPM_PACKAGE_NAME.test(name) || name.length > 214);
  if (invalid.length) throw new Error(`Not valid npm package names: ${invalid.join(', ')}`);
  const install = await installDependencies(siteDir);
  if (!install.ok) throw new Error(`Installing dependencies failed:\n${install.output}`);
  const result = await runCommand('npm', ['install', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund', ...names], {
    cwd: siteDir,
    timeoutMs: 600_000,
    env: npmEnv(),
  });
  if (result.code !== 0) throw new Error(`Couldn't add ${names.join(', ')}:\n${tail(`${result.stdout}\n${result.stderr}`, 3000)}`);
  markInstalled(siteDir);
}

/** The same checks the site's GitLab MR pipeline runs, inside the sandbox. */
export const SITE_CHECKS = [
  { name: 'type check', command: 'npm', args: ['run', 'check'] },
  { name: 'build', command: 'npm', args: ['run', 'build'] },
  { name: 'infrastructure synth', command: 'npm', args: ['run', 'synth'] },
] as const;

/**
 * Runs the site checks in the sandbox. `fast` skips the infrastructure synth,
 * for quick iterations where infrastructure files can't change.
 */
export async function runSiteChecks(workspace: Workspace, options: { fast?: boolean } = {}): Promise<CheckResult[]> {
  const sandbox = workspace.sandbox;
  if (!sandbox?.executeCommand) throw new Error('Site workspace has no sandbox');
  const results: CheckResult[] = [];
  const checks = options.fast ? SITE_CHECKS.filter(check => check.name !== 'infrastructure synth') : SITE_CHECKS;
  for (const check of checks) {
    const result = await sandbox.executeCommand(check.command, [...check.args], { timeout: 300_000 });
    const ok = result.exitCode === 0;
    results.push({
      name: check.name,
      command: `${check.command} ${check.args.join(' ')}`,
      ok,
      output: tail(`${result.stdout ?? ''}\n${result.stderr ?? ''}`, ok ? 500 : 6000),
    });
    // Later checks depend on earlier ones (synth needs dist/), so stop at the first failure.
    if (!ok) break;
  }
  return results;
}

export function formatFailures(results: CheckResult[]): string {
  return results
    .filter(result => !result.ok)
    .map(result => `### ${result.name} failed (\`${result.command}\`)\n\n\`\`\`\n${result.output}\n\`\`\``)
    .join('\n\n');
}
