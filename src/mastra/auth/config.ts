import { loadConfig } from '../config';
import { deriveKey, factorySecret } from './secrets';

/**
 * Sign-in with GitLab is always on unless DISABLE_AUTH=true. Everything it needs
 * must be configured; a missing or partial setup is refused at startup, so the
 * factory never falls back to unauthenticated single-user mode by accident.
 */
export type LoginConfig = {
  /** The main address people open the factory on, e.g. http://192.168.1.20:4000 (the first of publicUrls). */
  publicUrl: string;
  /** Every address the factory answers on (FACTORY_PUBLIC_URL, comma-separated), e.g. a LAN IP and a Tailscale name. */
  publicUrls: string[];
  gitlabUrl: string;
  clientId: string;
  clientSecret: string;
  /** Group whose members may use the factory. */
  groupId: string;
  /** The factory's own GitLab token, used to check group membership. */
  factoryToken: string;
  /** Minimum GitLab access level in the group (30 = Developer). */
  minAccessLevel: number;
  sessionKey: Buffer;
  keyStoreKey: Buffer;
  csrfKey: Buffer;
  sessionTtlSeconds: number;
};

export class LoginConfigError extends Error {
  override name = 'LoginConfigError';
}

/** DISABLE_AUTH: "true"/"1" turns sign-in off; unset, "false" or "0" keeps it on. Anything else is refused. */
export function authDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.DISABLE_AUTH?.trim().toLowerCase() ?? '';
  if (value === 'true' || value === '1') return true;
  if (value === '' || value === 'false' || value === '0') return false;
  throw new LoginConfigError(`DISABLE_AUTH must be true or false, not "${env.DISABLE_AUTH}"`);
}

/** The sign-in config, or null when DISABLE_AUTH=true (local single-user mode). */
export function loadLoginConfig(env: Record<string, string | undefined> = process.env): LoginConfig | null {
  if (authDisabled(env)) return null;

  const missing = ['GITLAB_OAUTH_CLIENT_ID', 'GITLAB_OAUTH_CLIENT_SECRET', 'FACTORY_PUBLIC_URL', 'FACTORY_SECRET', 'GITLAB_TOKEN', 'GITLAB_GROUP_ID'].filter(
    name => !env[name]?.trim(),
  );
  if (missing.length) {
    throw new LoginConfigError(
      `Sign-in with GitLab is required, but these are missing: ${missing.join(', ')}. To run locally without sign-in, set DISABLE_AUTH=true.`,
    );
  }
  const clientId = env.GITLAB_OAUTH_CLIENT_ID!.trim();

  const publicUrls = [...new Set(env.FACTORY_PUBLIC_URL!.split(',').map(url => url.trim().replace(/\/+$/, '')).filter(Boolean))];
  for (const url of publicUrls) {
    if (!/^https?:\/\/[^/]+$/.test(url)) throw new LoginConfigError(`FACTORY_PUBLIC_URL must be addresses like http://host:4000 (no path), separated by commas; "${url}" isn't one`);
  }
  // The gateway listens on one port, so every address must use it.
  const ports = new Set(publicUrls.map(url => new URL(url).port || (url.startsWith('https:') ? '443' : '80')));
  if (ports.size > 1) throw new LoginConfigError('All FACTORY_PUBLIC_URL addresses must use the same port');
  const publicUrl = publicUrls[0];

  const gitlab = loadConfig(env).gitlab!;
  const secret = factorySecret(env);
  const minAccessLevel = Number(env.FACTORY_MIN_ACCESS_LEVEL?.trim() || 30);
  if (![10, 15, 20, 30, 40, 50].includes(minAccessLevel)) throw new LoginConfigError('FACTORY_MIN_ACCESS_LEVEL must be a GitLab access level (10, 15, 20, 30, 40, 50)');

  return {
    publicUrl,
    publicUrls,
    gitlabUrl: gitlab.url.replace(/\/+$/, ''),
    clientId,
    clientSecret: env.GITLAB_OAUTH_CLIENT_SECRET!.trim(),
    groupId: gitlab.groupId,
    factoryToken: gitlab.token,
    minAccessLevel,
    sessionKey: deriveKey(secret, 'session'),
    keyStoreKey: deriveKey(secret, 'key-store'),
    csrfKey: deriveKey(secret, 'csrf'),
    sessionTtlSeconds: 12 * 60 * 60,
  };
}

/**
 * Admin access to Studio on this machine (traces, feedback, workflows). Studio
 * only listens on localhost; this token is its sign-in (Mastra's Simple Auth,
 * used through `studio.auth`). FACTORY_ADMIN_USER_ID decides whose stored API
 * keys Studio chats use, e.g. your own "gitlab:<id>".
 */
export type AdminConfig = { token: string; userId: string };

export function loadAdminConfig(env: Record<string, string | undefined> = process.env): AdminConfig | null {
  const token = env.FACTORY_ADMIN_TOKEN?.trim();
  if (!token) return null;
  if (token.length < 32) throw new LoginConfigError('FACTORY_ADMIN_TOKEN must be at least 32 random characters (openssl rand -hex 32)');
  const userId = env.FACTORY_ADMIN_USER_ID?.trim() || 'factory-admin';
  return { token, userId };
}

/** The configured address a request came in on (matched by its Host header), or the main one. */
export function publicUrlFor(config: Pick<LoginConfig, 'publicUrl' | 'publicUrls'>, host: string | undefined): string {
  const wanted = host?.toLowerCase();
  return config.publicUrls.find(url => new URL(url).host.toLowerCase() === wanted) ?? config.publicUrl;
}
