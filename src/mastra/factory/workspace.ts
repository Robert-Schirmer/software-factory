import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFilesystem, LocalSandbox, WORKSPACE_TOOLS, Workspace } from '@mastra/core/workspace';
import { MAX_VIEWED_BYTES } from './image-guard';

/**
 * Workspace for one site work copy, used by the site-builder agent and by the
 * checks step.
 *
 * - File tools are confined to the work copy.
 * - Shell commands run in a macOS Seatbelt (or Linux bubblewrap) sandbox: no
 *   network, writes only inside the work copy and temp dirs, and an environment
 *   with no tokens (only PATH plus the variables below).
 * - Dependencies are installed beforehand by step code (`npm ci`), because the
 *   sandbox has no network.
 */

const cache = new Map<string, Workspace>();

function sandboxEnv(siteDir: string): Record<string, string> {
  const home = join(tmpdir(), 'software-factory-home');
  mkdirSync(home, { recursive: true });
  return {
    HOME: home,
    npm_config_cache: join(tmpdir(), 'software-factory-npm-cache'),
    npm_config_update_notifier: 'false',
    ASTRO_TELEMETRY_DISABLED: '1',
    CI: '1',
    // Lets `cdk synth` run without AWS credentials or network.
    CDK_DISABLE_VERSION_CHECK: '1',
    FACTORY_SITE_DIR: siteDir,
  };
}

export function siteWorkspace(siteDir: string): Workspace {
  const existing = cache.get(siteDir);
  if (existing) return existing;

  const isolation = LocalSandbox.detectIsolation();
  const workspace = new Workspace({
    id: `site-${siteDir.split('/').pop()}`,
    name: 'Site work copy',
    filesystem: new LocalFilesystem({ basePath: siteDir }),
    sandbox: new LocalSandbox({
      workingDirectory: siteDir,
      env: sandboxEnv(siteDir),
      timeout: 300_000,
      isolation: isolation.available ? isolation.backend : 'none',
      nativeSandbox: { allowNetwork: false },
    }),
    tools: {
      // The builder runs unattended inside a workflow; GitLab review is the approval.
      requireApproval: false,
      // Larger images come back as a size note instead of pixels (see image-guard.ts for dimensions).
      [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: { maxMediaBytes: MAX_VIEWED_BYTES },
      [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: { requireReadBeforeWrite: true },
      [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: { requireReadBeforeWrite: true },
    },
  });
  cache.set(siteDir, workspace);
  return workspace;
}

export function isSandboxIsolated(): boolean {
  return LocalSandbox.detectIsolation().available;
}
