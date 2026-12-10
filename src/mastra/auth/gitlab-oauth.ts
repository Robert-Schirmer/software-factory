import { createHash, randomBytes } from 'node:crypto';
import type { FetchLike } from '../integrations/http';
import type { LoginConfig } from './config';
import type { FactoryUser } from './session';

/** GitLab OAuth (authorization code + PKCE), and the group membership check. */

export const callbackPath = '/factory/auth/callback';

export function newOAuthState(): { state: string; verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return {
    state: randomBytes(16).toString('base64url'),
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
}

/** publicUrl: the address the person is using; GitLab sends them back there. */
export function authorizeUrl(config: LoginConfig, state: string, challenge: string, publicUrl = config.publicUrl): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: `${publicUrl}${callbackPath}`,
    response_type: 'code',
    scope: 'read_user',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${config.gitlabUrl}/oauth/authorize?${params}`;
}

export class SignInError extends Error {
  override name = 'SignInError';
  constructor(
    message: string,
    /** Safe to show to the person signing in. */
    readonly publicMessage: string,
  ) {
    super(message);
  }
}

/** Exchanges the code, identifies the GitLab user and checks they may use the factory. */
export async function completeSignIn(
  config: LoginConfig,
  code: string,
  verifier: string,
  fetchImpl: FetchLike = fetch,
  publicUrl = config.publicUrl,
): Promise<FactoryUser> {
  const tokenResponse = await fetchImpl(`${config.gitlabUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: `${publicUrl}${callbackPath}`,
      code_verifier: verifier,
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenResponse.ok) throw new SignInError(`GitLab token exchange failed: HTTP ${tokenResponse.status}`, 'GitLab sign-in failed. Please try again.');
  const { access_token: accessToken } = (await tokenResponse.json()) as { access_token?: string };
  if (!accessToken) throw new SignInError('GitLab returned no access token', 'GitLab sign-in failed. Please try again.');

  const userResponse = await fetchImpl(`${config.gitlabUrl}/api/v4/user`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!userResponse.ok) throw new SignInError(`Reading the GitLab user failed: HTTP ${userResponse.status}`, 'GitLab sign-in failed. Please try again.');
  const user = (await userResponse.json()) as { id: number; username: string; name?: string; state?: string };
  if (user.state && user.state !== 'active') throw new SignInError(`GitLab user ${user.username} is ${user.state}`, 'Your GitLab account is not active.');

  // Membership is checked with the factory's own token, not the person's: they only granted read_user.
  const memberResponse = await fetchImpl(
    `${config.gitlabUrl}/api/v4/groups/${encodeURIComponent(config.groupId)}/members/all/${user.id}`,
    { headers: { 'PRIVATE-TOKEN': config.factoryToken }, signal: AbortSignal.timeout(15_000) },
  );
  const member = memberResponse.ok ? ((await memberResponse.json()) as { access_level?: number; state?: string }) : null;
  if (!member || (member.access_level ?? 0) < config.minAccessLevel || (member.state && member.state !== 'active')) {
    throw new SignInError(
      `GitLab user ${user.username} is not a member of group ${config.groupId} with access level ${config.minAccessLevel}+`,
      "You don't have access to the software factory. Ask a group Owner to add you to the factory's GitLab group.",
    );
  }
  return { id: `gitlab:${user.id}`, username: user.username, name: user.name || user.username };
}
