import { MastraAuthProvider } from '@mastra/core/server';
import type { MastraAuthRequest } from '@mastra/core/server';
import type { RevokedSessions } from './revocations';
import { type FactoryUser, verifySessionClaims } from './session';

export const SESSION_COOKIE = 'sf_session';

/**
 * Authentication for the Mastra server itself, which only listens on localhost.
 * People never talk to it directly: the gateway (src/mastra/gateway) signs them
 * in, checks their session and forwards allowed requests with the session as a
 * Bearer token. This provider verifies that token, so Mastra knows whose API
 * keys to use and whose conversations a request may touch, and so nothing else
 * on this machine (e.g. a web page in a browser) can use the factory unsigned.
 * Signed-out sessions are refused here too, not only by the gateway.
 */
export class FactoryAuthProvider extends MastraAuthProvider<FactoryUser> {
  constructor(
    private readonly sessionKey: Buffer,
    private readonly revoked?: RevokedSessions,
  ) {
    super({ name: 'factory-gateway' });
  }

  async authenticateToken(token: string, _request: MastraAuthRequest): Promise<FactoryUser | null> {
    const claims = token?.trim() ? verifySessionClaims(token.trim(), this.sessionKey) : null;
    if (!claims || this.revoked?.isRevoked(claims.sid)) return null;
    return claims.user;
  }

  /** Each person owns their own conversations; Mastra ignores any other owner a request names. */
  mapUserToResourceId(user: FactoryUser): string {
    return user.id;
  }

  async authorizeUser(user: FactoryUser): Promise<boolean> {
    return Boolean(user?.id);
  }
}
