import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * Where the factory keeps work copies of site repos: FACTORY_WORKDIR, or
 * ~/.software-factory/sites. Always outside this project, so the dev server
 * doesn't watch or bundle site checkouts.
 */
export function factoryWorkdir(env: Record<string, string | undefined> = process.env): string {
  return resolve(env.FACTORY_WORKDIR?.trim() || join(homedir(), '.software-factory', 'sites'));
}

/** Work copy directory for a GitLab project path, e.g. "group/acme-dental" -> <workdir>/group__acme-dental. */
export function siteWorkDir(projectPath: string, env: Record<string, string | undefined> = process.env): string {
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(projectPath) || projectPath.split('/').some(part => part === '..' || part === '.')) {
    throw new Error(`Invalid GitLab project path "${projectPath}"`);
  }
  return join(factoryWorkdir(env), projectPath.replaceAll('/', '__'));
}

/**
 * Finds templates/astro-site by walking up from the current directory. Under
 * `mastra dev` the process runs in src/mastra/public, and under `mastra start`
 * in .mastra/output, so a fixed relative path doesn't work. FACTORY_TEMPLATE_DIR
 * overrides the search.
 */
export function templateDir(env: Record<string, string | undefined> = process.env): string {
  if (env.FACTORY_TEMPLATE_DIR?.trim()) return resolve(env.FACTORY_TEMPLATE_DIR.trim());
  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, 'templates', 'astro-site');
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('templates/astro-site not found; set FACTORY_TEMPLATE_DIR');
    dir = parent;
  }
}
