import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MASTRA_NORMALIZED_USER_KEY, MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import { ANTHROPIC_KEYS, FIGMA_KEYS, UserKeyError, configureUserKeys, resolveUserKey } from '../factory/user-keys';
import type { FetchLike } from '../integrations/http';
import { loadAdminConfig, loadLoginConfig, publicUrlFor } from './config';
import { type ProfileStore, cleanProfile } from '../factory/user-profile';
import { completeSignIn } from './gitlab-oauth';
import { KeyStore } from './key-store';
import { ownerOf } from './owner';
import { FactoryAuthProvider, SESSION_COOKIE } from './provider';
import { RevokedSessions } from './revocations';
import { csrfToken, factoryRoutes } from './routes';
import { deriveKey } from './secrets';
import { readCookie, signSession, verifySession, verifySessionClaims } from './session';

const root = mkdtempSync(join(tmpdir(), 'factory-auth-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SECRET = 'x'.repeat(64);
const env = {
  GITLAB_OAUTH_CLIENT_ID: 'client-id',
  GITLAB_OAUTH_CLIENT_SECRET: 'client-secret',
  FACTORY_PUBLIC_URL: 'http://factory.local:4111',
  FACTORY_SECRET: SECRET,
  GITLAB_TOKEN: 'glpat-factory',
  GITLAB_GROUP_ID: '42',
};
const config = loadLoginConfig(env)!;
const alice = { id: 'gitlab:7', username: 'alice', name: 'Alice' };

describe('sessions', () => {
  const key = deriveKey(SECRET, 'session');

  it('round-trips a signed session', () => {
    expect(verifySession(signSession(alice, key, 60), key)).toEqual(alice);
  });

  it('rejects expired, tampered and foreign tokens', () => {
    const token = signSession(alice, key, 60, Date.now() - 120_000);
    expect(verifySession(token, key)).toBeNull();

    const valid = signSession(alice, key, 60);
    const [header, , signature] = valid.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'gitlab:1', username: 'admin', exp: 9_999_999_999 })).toString('base64url');
    expect(verifySession(`${header}.${forged}.${signature}`, key)).toBeNull();
    expect(verifySession(valid, deriveKey('y'.repeat(64), 'session'))).toBeNull();
    expect(verifySession('not-a-token', key)).toBeNull();
  });

  it('derives different keys per purpose', () => {
    expect(deriveKey(SECRET, 'session').equals(deriveKey(SECRET, 'key-store'))).toBe(false);
  });

  it('reads cookies', () => {
    expect(readCookie('a=1; sf_session=abc.def; b=2', 'sf_session')).toBe('abc.def');
    expect(readCookie('a=1', 'sf_session')).toBeNull();
  });
});

describe('key store', () => {
  it('encrypts keys at rest, readable only per user and kind', () => {
    const path = join(root, 'keys-basic', 'user-keys.json');
    const store = new KeyStore(path, deriveKey(SECRET, 'key-store'));
    expect(store.set('gitlab:7', 'anthropic', 'sk-ant-secret-value-1234').last4).toBe('1234');
    expect(store.get('gitlab:7', 'anthropic')).toBe('sk-ant-secret-value-1234');
    expect(store.get('gitlab:8', 'anthropic')).toBeNull();
    expect(readFileSync(path, 'utf8')).not.toContain('sk-ant-secret');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(store.info('gitlab:7').anthropic?.last4).toBe('1234');
    store.remove('gitlab:7', 'anthropic');
    expect(store.get('gitlab:7', 'anthropic')).toBeNull();
  });

  it("can't be read with another secret, or by swapping entries between users", () => {
    const path = join(root, 'keys-swap', 'user-keys.json');
    const store = new KeyStore(path, deriveKey(SECRET, 'key-store'));
    store.set('gitlab:7', 'anthropic', 'sk-ant-alice');
    expect(() => new KeyStore(path, deriveKey('z'.repeat(64), 'key-store')).get('gitlab:7', 'anthropic')).toThrow();

    const file = JSON.parse(readFileSync(path, 'utf8'));
    file.users['gitlab:8'] = { anthropic: file.users['gitlab:7'].anthropic };
    writeFileSync(path, JSON.stringify(file));
    expect(() => store.get('gitlab:8', 'anthropic')).toThrow();
  });
});

describe('per-user keys', () => {
  const contextFor = (userId?: string) => {
    const context = new RequestContext();
    if (userId) context.set(MASTRA_NORMALIZED_USER_KEY, { id: userId });
    return context;
  };

  it("uses the signed-in person's stored keys and never a shared one", () => {
    const store = new KeyStore(join(root, 'keys-resolve', 'user-keys.json'), deriveKey(SECRET, 'key-store'));
    store.set('gitlab:7', 'anthropic', 'sk-ant-alice');
    configureUserKeys({ store, settingsUrl: 'http://factory.local:4111/factory/settings' });
    try {
      const shared = { ANTHROPIC_API_KEY: 'sk-ant-shared' };
      expect(resolveUserKey(ANTHROPIC_KEYS, contextFor('gitlab:7'), shared)).toBe('sk-ant-alice');
      expect(() => resolveUserKey(ANTHROPIC_KEYS, contextFor(), shared)).toThrow(/no signed-in user/);
      expect(() => resolveUserKey(FIGMA_KEYS, contextFor('gitlab:7'), shared)).toThrow(/Add it at http:\/\/factory\.local:4111\/factory\/settings/);

      const spoofed = new RequestContext();
      spoofed.set('user', { id: 'gitlab:7' });
      expect(() => resolveUserKey(ANTHROPIC_KEYS, spoofed, shared)).toThrow(UserKeyError);
    } finally {
      configureUserKeys(null);
    }
  });

  it('uses .env keys in single-user mode', () => {
    expect(resolveUserKey(ANTHROPIC_KEYS, contextFor(), { ANTHROPIC_API_KEY: 'sk-ant-local' })).toBe('sk-ant-local');
    expect(() => resolveUserKey(FIGMA_KEYS, contextFor(), {})).toThrow(/Set FIGMA_TOKEN/);
  });
});

describe('FactoryAuthProvider (Mastra server, localhost only)', () => {
  const provider = new FactoryAuthProvider(config.sessionKey);
  const session = signSession(alice, config.sessionKey, 60);

  it('accepts the session the gateway forwards as a Bearer token', async () => {
    expect(await provider.authenticateToken(session, new Request('http://localhost:4111/api/agents'))).toEqual(alice);
  });

  it('ignores cookies: browsers never talk to Mastra directly', async () => {
    const withCookie = new Request('http://localhost:4111/api/agents', { headers: { cookie: `${SESSION_COOKIE}=${session}` } });
    expect(await provider.authenticateToken('', withCookie)).toBeNull();
  });

  it('rejects missing or invalid tokens', async () => {
    expect(await provider.authenticateToken('', new Request('http://localhost:4111/api/agents'))).toBeNull();
    expect(await provider.authenticateToken('garbage', new Request('http://localhost:4111/api/agents'))).toBeNull();
  });

  it('scopes conversations to the signed-in person', () => {
    expect(provider.mapUserToResourceId(alice)).toBe('gitlab:7');
  });

  it('refuses a signed-out session, not only at the gateway', async () => {
    const revoked = new RevokedSessions(join(root, `provider-revoked-${Math.random()}.json`));
    const guarded = new FactoryAuthProvider(config.sessionKey, revoked);
    const request = new Request('http://localhost:4111/api/agents');
    expect(await guarded.authenticateToken(session, request)).toEqual(alice);
    const claims = verifySessionClaims(session, config.sessionKey)!;
    revoked.revoke(claims.sid, claims.exp);
    expect(await guarded.authenticateToken(session, request)).toBeNull();
  });
});

describe('login config', () => {
  it('is required by default, and refuses missing or partial setups', () => {
    expect(() => loadLoginConfig({})).toThrow(/missing: GITLAB_OAUTH_CLIENT_ID, .*DISABLE_AUTH=true/);
    expect(() => loadLoginConfig({ DISABLE_AUTH: 'false' })).toThrow(/missing: GITLAB_OAUTH_CLIENT_ID/);
    expect(() => loadLoginConfig({ GITLAB_OAUTH_CLIENT_ID: 'x' })).toThrow(/missing: GITLAB_OAUTH_CLIENT_SECRET, FACTORY_PUBLIC_URL, FACTORY_SECRET/);
    expect(() => loadLoginConfig({ ...env, FACTORY_SECRET: 'short' })).toThrow(/at least 32/);
    expect(() => loadLoginConfig({ ...env, FACTORY_PUBLIC_URL: 'factory.local' })).toThrow(/FACTORY_PUBLIC_URL/);
  });

  it('accepts several comma-separated addresses on one port', () => {
    const both = loadLoginConfig({ ...env, FACTORY_PUBLIC_URL: 'http://192.168.1.20:4000, http://laptop.example.ts.net:4000/' })!;
    expect(both.publicUrl).toBe('http://192.168.1.20:4000');
    expect(both.publicUrls).toEqual(['http://192.168.1.20:4000', 'http://laptop.example.ts.net:4000']);
    expect(publicUrlFor(both, 'LAPTOP.example.ts.net:4000')).toBe('http://laptop.example.ts.net:4000');
    expect(publicUrlFor(both, 'evil.example:4000')).toBe('http://192.168.1.20:4000');
    expect(() => loadLoginConfig({ ...env, FACTORY_PUBLIC_URL: 'http://a:4000,http://b:5000' })).toThrow(/same port/);
    expect(() => loadLoginConfig({ ...env, FACTORY_PUBLIC_URL: 'http://a:4000,b' })).toThrow(/"b"/);
  });

  it('is off only with DISABLE_AUTH=true, and refuses unclear values', () => {
    expect(loadLoginConfig({ DISABLE_AUTH: 'true' })).toBeNull();
    expect(loadLoginConfig({ DISABLE_AUTH: '1' })).toBeNull();
    expect(loadLoginConfig({ ...env, DISABLE_AUTH: 'TRUE' })).toBeNull();
    expect(loadLoginConfig({ ...env, DISABLE_AUTH: '0' })).not.toBeNull();
    expect(() => loadLoginConfig({ DISABLE_AUTH: 'yes' })).toThrow(/DISABLE_AUTH must be true or false/);
  });
});

/** Fake GitLab: OAuth token exchange, current user, and group membership. */
function fakeGitLab(member: { access_level: number; state?: string } | null) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'user-access-token' });
    if (url.endsWith('/api/v4/user')) return Response.json({ id: 7, username: 'alice', name: 'Alice', state: 'active' });
    if (url.includes('/groups/42/members/all/7')) {
      expect((init?.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('glpat-factory');
      return member ? Response.json(member) : new Response('{}', { status: 404 });
    }
    if (url.startsWith('https://api.anthropic.com/')) {
      const key = (init?.headers as Record<string, string>)['x-api-key'];
      return new Response('{}', { status: key === 'sk-ant-good' ? 200 : 401 });
    }
    return new Response('{}', { status: 404 });
  };
  return { fetchImpl, calls };
}

describe('GitLab sign-in', () => {
  it('signs in group members with enough access', async () => {
    expect(await completeSignIn(config, 'code', 'verifier', fakeGitLab({ access_level: 30 }).fetchImpl)).toEqual(alice);
  });

  it.each([
    ['non-members', null],
    ['members below Developer', { access_level: 20 }],
    ['blocked members', { access_level: 30, state: 'blocked' }],
  ])('refuses %s', async (_case, member) => {
    await expect(completeSignIn(config, 'code', 'verifier', fakeGitLab(member).fetchImpl)).rejects.toThrow(/not a member/);
  });
});

describe('factory routes', () => {
  function app(fetchImpl: FetchLike) {
    const keyStore = new KeyStore(join(root, `keys-routes-${Math.random()}`, 'user-keys.json'), config.keyStoreKey);
    const hono = new Hono();
    for (const route of factoryRoutes(config, { fetchImpl, keyStore })) {
      hono.on(route.method as string, route.path, (route as unknown as { handler: never }).handler);
    }
    return { hono, keyStore };
  }
  const session = signSession(alice, config.sessionKey, 60);
  const cookieHeader = `${SESSION_COOKIE}=${session}`;

  it('shows a sign-in page, and sends signed-in people to the chat', async () => {
    const { hono } = app(fakeGitLab(null).fetchImpl);
    const response = await hono.request('/factory/login');
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('href="/factory/login/start"');
    expect(html).toContain('href="/theme.css"');
    expect((await hono.request('/factory/login', { headers: { cookie: cookieHeader } })).headers.get('location')).toBe('/');
  });

  it('starts sign-in with state and PKCE', async () => {
    const response = await app(fakeGitLab(null).fetchImpl).hono.request('/factory/login/start');
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin + location.pathname).toBe('https://gitlab.com/oauth/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe('http://factory.local:4111/factory/auth/callback');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Lax/);
  });

  it('sends people back to the address they signed in on', async () => {
    const keyStore = new KeyStore(join(root, `keys-routes-${Math.random()}`, 'user-keys.json'), config.keyStoreKey);
    const twoAddresses = { ...config, publicUrls: [config.publicUrl, 'http://laptop.example.ts.net:4111'] };
    const hono = new Hono();
    for (const route of factoryRoutes(twoAddresses, { fetchImpl: fakeGitLab(null).fetchImpl, keyStore })) {
      hono.on(route.method as string, route.path, (route as unknown as { handler: never }).handler);
    }
    const response = await hono.request('/factory/login/start', { headers: { host: 'laptop.example.ts.net:4111' } });
    expect(new URL(response.headers.get('location')!).searchParams.get('redirect_uri')).toBe('http://laptop.example.ts.net:4111/factory/auth/callback');
  });

  it('rejects a callback whose state does not match', async () => {
    const response = await app(fakeGitLab({ access_level: 30 }).fetchImpl).hono.request('/factory/auth/callback?code=c&state=forged', {
      headers: { cookie: 'sf_oauth=real.verifier' },
    });
    expect(response.status).toBe(400);
  });

  it('signs in, sets an HttpOnly session cookie and sends new users to settings', async () => {
    const response = await app(fakeGitLab({ access_level: 30 }).fetchImpl).hono.request('/factory/auth/callback?code=c&state=s1', {
      headers: { cookie: 'sf_oauth=s1.verifier' },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/factory/settings?welcome=1');
    const sessionCookie = response.headers.getSetCookie().find(value => value.startsWith(`${SESSION_COOKIE}=`))!;
    expect(sessionCookie).toMatch(/HttpOnly; SameSite=Lax; Max-Age=43200/);
    expect(verifySession(decodeURIComponent(sessionCookie.split(';')[0].split('=')[1]), config.sessionKey)).toEqual(alice);
  });

  it('shows settings only when signed in', async () => {
    const { hono } = app(fakeGitLab(null).fetchImpl);
    expect((await hono.request('/factory/settings')).headers.get('location')).toBe('/factory/login');
    const page = await (await hono.request('/factory/settings', { headers: { cookie: cookieHeader } })).text();
    expect(page).toContain('Signed in as Alice (@alice)');
    expect(page).toContain('Not set');
  });

  it('requires the CSRF token to change keys', async () => {
    const { hono, keyStore } = app(fakeGitLab(null).fetchImpl);
    const response = await hono.request('/factory/settings', {
      method: 'POST',
      headers: { cookie: cookieHeader, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ kind: 'anthropic', action: 'save', value: 'sk-ant-good', csrf: 'wrong' }).toString(),
    });
    expect(response.headers.get('location')).toBe('/factory/settings?status=expired');
    expect(keyStore.get(alice.id, 'anthropic')).toBeNull();
  });

  it('tests keys before storing them, and never shows them again', async () => {
    const { hono, keyStore } = app(fakeGitLab(null).fetchImpl);
    const post = (value: string) =>
      hono.request('/factory/settings', {
        method: 'POST',
        headers: { cookie: cookieHeader, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ kind: 'anthropic', action: 'save', value, csrf: csrfToken(config, session) }).toString(),
      });

    expect((await post('sk-ant-bad')).headers.get('location')).toBe('/factory/settings?status=invalid-anthropic');
    expect(keyStore.get(alice.id, 'anthropic')).toBeNull();

    expect((await post('sk-ant-good')).headers.get('location')).toBe('/factory/settings?status=saved-anthropic');
    expect(keyStore.get(alice.id, 'anthropic')).toBe('sk-ant-good');
    const page = await (await hono.request('/factory/settings?status=saved-anthropic', { headers: { cookie: cookieHeader } })).text();
    expect(page).toContain('…good');
    expect(page).not.toContain('sk-ant-good');
  });

  it('saves, shows and clears About you, only with the CSRF token and within the limit', async () => {
    const stored = new Map<string, string>();
    const profiles: ProfileStore = {
      get: async userId => stored.get(userId) ?? '',
      set: async (userId, text) => {
        const cleaned = cleanProfile(text);
        stored.set(userId, cleaned);
        return cleaned;
      },
    };
    const keyStore = new KeyStore(join(root, `keys-profile-${Math.random()}`, 'user-keys.json'), config.keyStoreKey);
    const hono = new Hono();
    for (const route of factoryRoutes(config, { fetchImpl: fakeGitLab(null).fetchImpl, keyStore, profiles })) {
      hono.on(route.method as string, route.path, (route as unknown as { handler: never }).handler);
    }
    const post = (fields: Record<string, string>) =>
      hono.request('/factory/settings', {
        method: 'POST',
        headers: { cookie: cookieHeader, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ kind: 'profile', csrf: csrfToken(config, session), ...fields }).toString(),
      });

    expect((await post({ action: 'save', value: 'Hi', csrf: 'wrong' })).headers.get('location')).toBe('/factory/settings?status=expired');
    expect(stored.get(alice.id)).toBeUndefined();

    expect((await post({ action: 'save', value: "I'm the <b>planner</b>.\r\nKeep it short." })).headers.get('location')).toBe('/factory/settings?status=saved-profile');
    expect(stored.get(alice.id)).toBe("I'm the <b>planner</b>.\nKeep it short.");
    const page = await (await hono.request('/factory/settings', { headers: { cookie: cookieHeader } })).text();
    expect(page).toContain('About you');
    expect(page).toContain('I&#39;m the &lt;b&gt;planner&lt;/b&gt;.');
    expect(page).not.toContain('<b>planner</b>');

    expect((await post({ action: 'save', value: 'x'.repeat(2001) })).headers.get('location')).toBe('/factory/settings?status=long-profile');
    expect(stored.get(alice.id)).toBe("I'm the <b>planner</b>.\nKeep it short.");

    expect((await post({ action: 'remove' })).headers.get('location')).toBe('/factory/settings?status=cleared-profile');
    expect(stored.get(alice.id)).toBe('');
  });

  it('hides About you when there is no profile store', async () => {
    const page = await (await app(fakeGitLab(null).fetchImpl).hono.request('/factory/settings', { headers: { cookie: cookieHeader } })).text();
    expect(page).not.toContain('About you');
  });
});

describe('signing out', () => {
  const session = signSession(alice, config.sessionKey, 60);
  const cookieHeader = `${SESSION_COOKIE}=${session}`;
  const mount = () => {
    const dir = join(root, `logout-${Math.random()}`);
    const revoked = new RevokedSessions(join(dir, 'revoked-sessions.json'));
    const keyStore = new KeyStore(join(dir, 'k.json'), config.keyStoreKey);
    const hono = new Hono();
    for (const route of factoryRoutes(config, { fetchImpl: fakeGitLab(null).fetchImpl, keyStore, revoked })) {
      hono.on(route.method as string, route.path, (route as unknown as { handler: never }).handler);
    }
    return { hono, revoked, dir };
  };

  it('clears the cookie and revokes the session', async () => {
    const { hono, revoked, dir } = mount();
    const response = await hono.request('/factory/logout', { headers: { cookie: cookieHeader } });
    expect(response.headers.get('set-cookie')).toMatch(/sf_session=; .*Max-Age=0/);
    expect(revoked.isRevoked(verifySessionClaims(session, config.sessionKey)!.sid)).toBe(true);
    expect((await hono.request('/factory/settings', { headers: { cookie: cookieHeader } })).headers.get('location')).toBe('/factory/login');

    // Survives a restart.
    const reloaded = new RevokedSessions(join(dir, 'revoked-sessions.json'));
    expect(reloaded.isRevoked(verifySessionClaims(session, config.sessionKey)!.sid)).toBe(true);
  });

  it('drops revocations once the session would have expired', () => {
    const list = new RevokedSessions(join(root, `revoked-${Math.random()}.json`));
    list.revoke('old', Math.floor(Date.now() / 1000) - 10);
    list.revoke('current', Math.floor(Date.now() / 1000) + 600);
    expect(list.isRevoked('old')).toBe(false);
    expect(list.isRevoked('current')).toBe(true);
  });

});

describe('Studio admin access', () => {
  it('is off without a token, and requires a long one', () => {
    expect(loadAdminConfig({})).toBeNull();
    expect(() => loadAdminConfig({ FACTORY_ADMIN_TOKEN: 'short' })).toThrow(/at least 32/);
  });

  it("uses the configured user's stored keys for Studio chats", () => {
    expect(loadAdminConfig({ FACTORY_ADMIN_TOKEN: 'a'.repeat(64), FACTORY_ADMIN_USER_ID: 'gitlab:45009612' })).toEqual({
      token: 'a'.repeat(64),
      userId: 'gitlab:45009612',
    });
    expect(loadAdminConfig({ FACTORY_ADMIN_TOKEN: 'a'.repeat(64) })?.userId).toBe('factory-admin');
  });
});

describe('ownerOf (whose conversations a request may use)', () => {
  it('uses the verified user, and never falls back to the local user when sign-in is on', () => {
    const verified = new RequestContext();
    verified.set(MASTRA_RESOURCE_ID_KEY, 'gitlab:7');
    expect(ownerOf(verified, true)).toBe('gitlab:7');
    expect(ownerOf(new RequestContext(), true)).toBeNull();
    expect(ownerOf(undefined, true)).toBeNull();
    expect(ownerOf(new RequestContext(), false)).toBe('local');
  });
});
