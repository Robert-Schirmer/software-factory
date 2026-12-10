import { MASTRA_RESOURCE_ID_KEY, type RequestContext } from '@mastra/core/request-context';

/**
 * Who a request acts for, as the owner of conversations (Mastra's resource ID).
 * Used by every factory route that reads or changes someone's conversations.
 */

/** Single-user mode has no sign-in; conversations there belong to this resource ID (the chat app uses it too). */
export const LOCAL_OWNER = 'local';

/**
 * The owner a request may act for. With sign-in, Mastra's auth
 * (FactoryAuthProvider) verifies the session before a route runs and sets
 * MASTRA_RESOURCE_ID_KEY, which clients can't set. Without sign-in it's the
 * single local user. With sign-in on and no verified user: null, so the caller
 * refuses; it never falls back to the local user's conversations.
 */
export function ownerOf(requestContext: RequestContext | undefined, signInRequired: boolean): string | null {
  const owner = requestContext?.get(MASTRA_RESOURCE_ID_KEY);
  if (typeof owner === 'string' && owner) return owner;
  return signInRequired ? null : LOCAL_OWNER;
}
