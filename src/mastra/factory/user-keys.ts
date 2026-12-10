import { MASTRA_NORMALIZED_USER_KEY, type RequestContext } from '@mastra/core/request-context';
import type { KeyKind, KeyStore } from '../auth/key-store';

/**
 * Per-person API keys for outside services (Anthropic, Figma).
 *
 * With sign-in with GitLab, each person enters their own keys on the factory's
 * settings page (/factory/settings); they're stored encrypted on this machine
 * (auth/key-store.ts). The signed-in user is read from MASTRA_NORMALIZED_USER_KEY,
 * a reserved request context key that only the server sets after verifying the
 * session, so nobody can pick another person's key. Workflow runs store the
 * user's ID, never a key.
 *
 * Without sign-in (local, single user), the shared variable from .env is used
 * (ANTHROPIC_API_KEY, FIGMA_TOKEN).
 */

export type UserKeySpec = {
  service: string;
  kind: KeyKind;
  /** Single-user fallback when sign-in is off. */
  sharedVar: string;
};

export const ANTHROPIC_KEYS: UserKeySpec = { service: 'Anthropic', kind: 'anthropic', sharedVar: 'ANTHROPIC_API_KEY' };
export const FIGMA_KEYS: UserKeySpec = { service: 'Figma', kind: 'figma', sharedVar: 'FIGMA_TOKEN' };

export class UserKeyError extends Error {
  override name = 'UserKeyError';
}

type KeySource = { store: KeyStore; settingsUrl: string } | null;
let source: KeySource = null;

/** Called once at startup: the key store when sign-in is on, null for single-user mode. */
export function configureUserKeys(next: KeySource): void {
  source = next;
}

export function signedInUserId(requestContext: RequestContext | undefined): string | null {
  const user = requestContext?.get(MASTRA_NORMALIZED_USER_KEY) as { id?: unknown } | undefined;
  return typeof user?.id === 'string' && user.id ? user.id : null;
}

/** The signed-in person's key, or the shared key in single-user mode. Error messages never contain keys. */
export function resolveUserKey(spec: UserKeySpec, requestContext: RequestContext | undefined, env: Record<string, string | undefined> = process.env): string {
  if (source) {
    const userId = signedInUserId(requestContext);
    // Sign-in is on but this run has no verified user: never fall back to a shared key.
    if (!userId) throw new UserKeyError(`This request has no signed-in user, so no ${spec.service} key can be chosen. Sign in first.`);
    const key = source.store.get(userId, spec.kind);
    if (!key) {
      throw new UserKeyError(`You haven't added your ${spec.service} ${spec.kind === 'figma' ? 'token' : 'API key'} yet. Add it at ${source.settingsUrl}`);
    }
    return key;
  }
  const shared = env[spec.sharedVar]?.trim();
  if (!shared) throw new UserKeyError(`Set ${spec.sharedVar} in .env (single-user mode, DISABLE_AUTH=true), or set up sign-in with GitLab (see README).`);
  return shared;
}

/** The verified signed-in user (from the server-set reserved key), or null. */
export function signedInUser(requestContext: RequestContext | undefined): { id: string; name: string | null } | null {
  const user = requestContext?.get(MASTRA_NORMALIZED_USER_KEY) as { id?: unknown; name?: unknown } | undefined;
  if (typeof user?.id !== 'string' || !user.id) return null;
  return { id: user.id, name: typeof user.name === 'string' ? user.name : null };
}
