import { runCommand } from './process';
import { tail } from './process';

/**
 * Git operations for site work copies, run by workflow step code (never by agents).
 *
 * Authentication: the GitLab token is passed per command through GIT_CONFIG_*
 * environment variables as an HTTP Authorization header. It's never part of the
 * remote URL, a command-line argument, or .git/config, so the work copy the
 * builder agent can read contains no credentials.
 */

export type GitAuth = { token: string } | null;

export const FACTORY_AUTHOR = { name: 'Software Factory', email: 'software-factory@noreply.local' };

export class GitError extends Error {
  override name = 'GitError';
}

function authEnv(auth: GitAuth): Record<string, string> {
  if (!auth) return {};
  const basic = Buffer.from(`oauth2:${auth.token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

export async function git(
  cwd: string,
  args: string[],
  options: { auth?: GitAuth; timeoutMs?: number; raw?: boolean } = {},
): Promise<string> {
  const result = await runCommand('git', args, {
    cwd,
    timeoutMs: options.timeoutMs ?? 120_000,
    env: {
      // No prompts, no user/system config (credential helpers, hooks paths).
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: process.env.HOME ?? '/tmp',
      GIT_AUTHOR_NAME: FACTORY_AUTHOR.name,
      GIT_AUTHOR_EMAIL: FACTORY_AUTHOR.email,
      GIT_COMMITTER_NAME: FACTORY_AUTHOR.name,
      GIT_COMMITTER_EMAIL: FACTORY_AUTHOR.email,
      ...authEnv(options.auth ?? null),
    },
  });
  if (result.code !== 0) {
    throw new GitError(`git ${args[0]} failed${result.timedOut ? ' (timed out)' : ''}: ${tail(result.stderr || result.stdout, 2000)}`);
  }
  // Porcelain formats start with a significant space, so callers parsing them ask for raw output.
  return options.raw ? result.stdout : result.stdout.trim();
}

/**
 * Makes `dir` a clean checkout of the remote's main branch: clones if missing,
 * otherwise fetches and hard-resets. Anything left from an earlier run is discarded.
 */
export async function syncMain(dir: string, remoteUrl: string, auth: GitAuth): Promise<string> {
  const { existsSync, mkdirSync } = await import('node:fs');
  if (!existsSync(`${dir}/.git`)) {
    mkdirSync(dir, { recursive: true });
    await git(dir, ['clone', '--quiet', remoteUrl, '.'], { auth, timeoutMs: 300_000 });
  } else {
    await git(dir, ['remote', 'set-url', 'origin', remoteUrl]);
    await git(dir, ['fetch', '--quiet', '--prune', 'origin'], { auth, timeoutMs: 300_000 });
  }
  await git(dir, ['checkout', '--quiet', '--force', '-B', 'main', 'origin/main']);
  // -x would also remove ignored files like node_modules; keep them to avoid reinstalling.
  await git(dir, ['clean', '-fdq']);
  return git(dir, ['rev-parse', 'HEAD']);
}

/**
 * Checks out an existing remote branch (e.g. an open merge request's source
 * branch) as a clean local branch. Call after syncMain, which fetched it.
 */
export async function checkoutRemoteBranch(dir: string, branch: string): Promise<string> {
  await git(dir, ['checkout', '--quiet', '--force', '-B', branch, `origin/${branch}`]);
  await git(dir, ['clean', '-fdq']);
  return git(dir, ['rev-parse', 'HEAD']);
}

export async function createBranch(dir: string, branch: string): Promise<void> {
  await git(dir, ['checkout', '--quiet', '-B', branch]);
}

/** Paths changed in the working tree (including untracked files) relative to HEAD, except the scratch folder. */
export async function changedPaths(dir: string): Promise<string[]> {
  const status = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { raw: true });
  const paths: string[] = [];
  const entries = status.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2);
    paths.push(entry.slice(3));
    // Renames and copies are followed by the original path.
    if (code.includes('R') || code.includes('C')) i++;
  }
  return paths.filter(path => path !== SCRATCH_DIR && !path.startsWith(`${SCRATCH_DIR}/`));
}

export async function restorePaths(dir: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  // Tracked files go back to HEAD; new files are removed.
  const tracked = (await git(dir, ['ls-files', '-z', '--', ...paths], { raw: true })).split('\0').filter(Boolean);
  if (tracked.length) await git(dir, ['checkout', '--quiet', 'HEAD', '--', ...tracked]);
  const untracked = paths.filter(path => !tracked.includes(path));
  if (untracked.length) await git(dir, ['clean', '-fdq', '--', ...untracked]);
}

/** Scratch space agents may use in a work copy (e.g. resized image copies); never committed. */
export const SCRATCH_DIR = '.tmp';

export async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, ['add', '--all', '--', '.', `:(exclude)${SCRATCH_DIR}`]);
  await git(dir, ['commit', '--quiet', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

export async function push(dir: string, branch: string, auth: GitAuth): Promise<void> {
  await git(dir, ['push', '--quiet', '--force-with-lease', 'origin', `${branch}:${branch}`], { auth, timeoutMs: 300_000 });
}

/**
 * Pushes without any force: refused when the remote branch has commits this
 * work copy doesn't have (someone pushed meanwhile). For branches the factory
 * doesn't own, such as a developer's merge request branch.
 */
export async function pushFastForward(dir: string, branch: string, auth: GitAuth): Promise<void> {
  await git(dir, ['push', '--quiet', 'origin', `${branch}:${branch}`], { auth, timeoutMs: 300_000 });
}

export type CommitSummary = { sha: string; author: string; date: string; subject: string };

/** Commits reachable from `to` but not from `from`, newest first. */
export async function commitsBetween(dir: string, from: string, to: string): Promise<CommitSummary[]> {
  const out = await git(dir, ['log', '--format=%H%x1f%an%x1f%aI%x1f%s', `${from}..${to}`]);
  return out
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [sha, author, date, subject] = line.split('\x1f');
      return { sha, author, date, subject };
    });
}

export async function isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(dir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}
