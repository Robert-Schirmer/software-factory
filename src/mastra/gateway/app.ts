import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { Hono } from 'hono';
import type { LoginConfig } from '../auth/config';
import type { KeyStore } from '../auth/key-store';
import { SESSION_COOKIE } from '../auth/provider';
import type { RevokedSessions } from '../auth/revocations';
import { factoryRoutes } from '../auth/routes';
import { type SessionClaims, readCookie, verifySessionClaims } from '../auth/session';
import type { FetchLike } from '../integrations/http';
import { DEFAULT_MODEL_ID, MODEL_CONTEXT_KEY, availableModels, chatNeedsAnthropicKey } from '../factory/models';
import { hostsFor, localGuard } from './local-guard';
import type { ProfileStore } from '../factory/user-profile';
import { MAX_CHAT_BODY_BYTES, PASSED_RESPONSE_HEADERS, decide, sanitizeChatBody, sanitizeFeedbackBody, sanitizeObserveBody } from './proxy';

/**
 * The only part of the factory reachable from the network. It serves the chat
 * app and the sign-in/settings pages, and forwards a small allowlist of API
 * calls to the Mastra server on localhost (see proxy.ts).
 */

export type GatewayOptions = {
  /** Sign-in with GitLab; null in single-user mode (then the gateway only listens on localhost). */
  login: LoginConfig | null;
  keyStore: KeyStore | null;
  revoked?: RevokedSessions;
  /** Each person's "About you" (Settings), read by the Site Manager. */
  profiles?: ProfileStore;
  /** Mastra server on localhost, e.g. http://localhost:4111 */
  mastraUrl: string;
  /** Built chat app (ui/dist), or null if it hasn't been built. */
  uiDir: string | null;
  /** The origins people use, for the CSRF check. */
  allowedOrigins: string[];
  fetchImpl?: FetchLike;
};

/** Header the app sends on API writes. Cross-site pages can't add it without a CORS preflight, which the gateway never allows. */
export const REQUEST_HEADER = 'x-factory-request';

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

export function createGatewayApp(options: GatewayOptions): Hono {
  const app = new Hono();
  const fetchImpl = options.fetchImpl ?? fetch;
  const { login } = options;

  app.use('*', async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
  });

  // Only answer to the names people use (blocks DNS rebinding).
  app.use('*', localGuard({ allowedHosts: hostsFor(options.allowedOrigins) }));

  /** The signed-in session, or null. In single-user mode there are no sessions. */
  const session = (cookieHeader: string | undefined): { token: string; claims: SessionClaims } | null => {
    if (!login) return null;
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    const claims = token ? verifySessionClaims(token, login.sessionKey) : null;
    if (!token || !claims || options.revoked?.isRevoked(claims.sid)) return null;
    return { token, claims };
  };
  const sessionToken = (cookieHeader: string | undefined) => session(cookieHeader)?.token ?? null;

  // Access log for API calls: who, what, result, duration. Never query strings,
  // tokens or message contents.
  app.use('/api/*', async (c, next) => {
    const started = Date.now();
    await next();
    const user = session(c.req.header('cookie'))?.claims.user;
    const who = user ? `${user.id} (${user.username})` : login ? '-' : 'local';
    console.info(`[gateway] ${who} ${c.req.method} ${new URL(c.req.url).pathname} ${c.res.status} ${Date.now() - started}ms`);
  });


  // Sign-in, sign-out, settings and /factory/me.
  if (login && options.keyStore) {
    for (const route of factoryRoutes(login, { keyStore: options.keyStore, revoked: options.revoked, profiles: options.profiles, fetchImpl: options.fetchImpl })) {
      const { method, path, handler } = route as unknown as { method: string; path: string; handler: Parameters<typeof app.on>[2] };
      app.on(method, path, handler);
    }
  } else {
    app.get('/factory/me', c => c.json({ name: 'Local user', username: 'local', hasAnthropicKey: true, hasFigmaToken: true, singleUser: true }));
  }

  // Models people can choose in the chat app.
  app.get('/factory/models', async c => c.json({ models: await availableModels(), default: DEFAULT_MODEL_ID }));

  // The allowlisted slice of the Mastra API.
  app.all('/api/*', async c => {
    const url = new URL(c.req.url);
    const decision = decide(c.req.method, url.pathname, url.searchParams);
    if (!decision.allowed) return c.json({ error: decision.reason }, decision.status as 403 | 404);

    if (c.req.method !== 'GET') {
      // CSRF: writes must come from the app itself.
      if (c.req.header(REQUEST_HEADER) !== '1' || !options.allowedOrigins.includes(c.req.header('origin') ?? '')) {
        return c.json({ error: 'Request not allowed' }, 403);
      }
    }

    const current = session(c.req.header('cookie'));
    const token = current?.token ?? null;
    if (login && !current) return c.json({ error: 'Not signed in' }, 401);

    let body: string | undefined;
    if (decision.body === 'chat' || decision.body === 'feedback' || decision.body === 'observe') {
      const raw = await c.req.text();
      if (raw.length > MAX_CHAT_BODY_BYTES) return c.json({ error: 'Message too large' }, 413);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return c.json({ error: 'Invalid request' }, 400);
      }
      const sanitized =
        decision.body === 'chat' ? sanitizeChatBody(parsed) : decision.body === 'observe' ? sanitizeObserveBody(parsed) : sanitizeFeedbackBody(parsed);
      if (!sanitized.ok) return c.json({ error: sanitized.reason }, 400);
      body = sanitized.body;
      // Claude chats need the person's own Anthropic key (local models don't); say so clearly instead of calling the model.
      if (decision.body === 'chat' && current) {
        const model = (JSON.parse(body) as { requestContext?: Record<string, string> }).requestContext?.[MODEL_CONTEXT_KEY];
        if (chatNeedsAnthropicKey(model) && !options.keyStore?.info(current.claims.user.id).anthropic) {
          return c.json({ error: 'Add your Anthropic API key in Settings (/factory/settings) before chatting, or pick a local model.' }, 409);
        }
      }
    } else if (decision.body === 'none') {
      body = '{}';
    }

    const upstream = await fetchImpl(`${options.mastraUrl}${decision.path}${decision.query ? `?${decision.query}` : ''}`, {
      method: c.req.method,
      headers: {
        accept: c.req.header('accept') ?? 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body,
      // Ends this connection when the browser goes away. The agent run itself carries on (Mastra keeps
      // runs going after a disconnect), so a refreshed page can reconnect; Stop calls the abort route.
      signal: c.req.raw.signal,
    });
    const headers = new Headers();
    for (const name of PASSED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  });

  // The chat app.
  const serveFile = (relativePath: string): Response | null => {
    if (!options.uiDir) return null;
    const full = normalize(join(options.uiDir, relativePath));
    if (!full.startsWith(options.uiDir + sep) || !existsSync(full) || !statSync(full).isFile()) return null;
    const immutable = relativePath.startsWith('assets/');
    return new Response(readFileSync(full), {
      headers: {
        'content-type': CONTENT_TYPES[extname(full)] ?? 'application/octet-stream',
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
      },
    });
  };

  app.get('/assets/*', c => serveFile(new URL(c.req.url).pathname.slice(1)) ?? c.notFound());
  app.get('/favicon.svg', c => serveFile('favicon.svg') ?? c.notFound());
  // Shared colours and theme switch, also used by the sign-in and settings pages (before sign-in too).
  app.get('/theme.css', c => serveFile('theme.css') ?? c.notFound());
  app.get('/theme.js', c => serveFile('theme.js') ?? c.notFound());

  app.get('*', c => {
    if (login && !sessionToken(c.req.header('cookie'))) return c.redirect('/factory/login', 302);
    return (
      serveFile('index.html') ??
      c.html('<p>The chat app hasn\'t been built yet. Run <code>npm run build</code> (or <code>npm run dev</code>).</p>', 503)
    );
  });

  return app;
}
