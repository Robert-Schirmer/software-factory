import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { installDependencies, runSiteChecks } from './checks';
import { copyTemplate } from './template';
import { isSandboxIsolated, siteWorkspace } from './workspace';

/**
 * Slow: installs the template's dependencies and runs the real site checks in
 * the builder's sandbox. Run with FACTORY_SLOW_TESTS=1 npm test.
 */
describe.skipIf(!process.env.FACTORY_SLOW_TESTS)('site sandbox (slow)', () => {
  const TEMPLATE = new URL('../../../templates/astro-site/', import.meta.url).pathname;
  const siteDir = mkdtempSync(join(tmpdir(), 'factory-sandbox-'));
  const outsideProbe = new URL('../../../.sandbox-probe', import.meta.url).pathname;
  afterAll(() => {
    rmSync(siteDir, { recursive: true, force: true });
    rmSync(outsideProbe, { force: true });
  });

  it('uses OS isolation on this machine', () => {
    expect(isSandboxIsolated()).toBe(true);
  });

  it('runs check, build and synth inside the sandbox', { timeout: 600_000 }, async () => {
    copyTemplate(TEMPLATE, siteDir);
    const install = await installDependencies(siteDir);
    expect(install.ok, install.output).toBe(true);

    const results = await runSiteChecks(siteWorkspace(siteDir));
    for (const result of results) expect(result.ok, `${result.name}:\n${result.output}`).toBe(true);
    expect(results.map(result => result.name)).toEqual(['type check', 'build', 'infrastructure synth']);
    expect(existsSync(join(siteDir, 'dist/index.html'))).toBe(true);
  });

  it('blocks network access, writes outside the work copy, and secrets', { timeout: 60_000 }, async () => {
    const sandbox = siteWorkspace(siteDir).sandbox!;
    process.env.SF_TEST_SECRET = 'should-not-leak';

    const network = await sandbox.executeCommand!('curl', ['-sS', '-m', '5', '-o', '/dev/null', 'https://registry.npmjs.org/']);
    expect(network.exitCode).not.toBe(0);

    await sandbox.executeCommand!('sh', ['-c', `echo x > '${outsideProbe}'`]);
    expect(existsSync(outsideProbe)).toBe(false);

    const env = await sandbox.executeCommand!('sh', ['-c', 'echo "[$SF_TEST_SECRET][$GITLAB_TOKEN][$ANTHROPIC_API_KEY]"']);
    expect(env.stdout.trim()).toBe('[][][]');
  });
});
