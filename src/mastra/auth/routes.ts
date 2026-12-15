import { createHmac, timingSafeEqual } from 'node:crypto';
import { registerApiRoute } from '@mastra/core/server';
import type { FetchLike } from '../integrations/http';
import { type LoginConfig, publicUrlFor } from './config';
import { SignInError, authorizeUrl, callbackPath, completeSignIn, newOAuthState } from './gitlab-oauth';
import { type KeyKind, KeyStore, keyStorePath } from './key-store';
import { SESSION_COOKIE } from './provider';
import type { RevokedSessions } from './revocations';
import { MAX_PROFILE_CHARS, type ProfileStore, ProfileTooLongError } from '../factory/user-profile';
import { type FactoryUser, readCookie, signSession, verifySessionClaims } from './session';

/**
 * The factory's own pages: sign in with GitLab, sign out, and settings where
 * each person enters their own API keys. Served by the gateway under /factory/
 * (see gateway/app.ts), never by the Mastra server.
 */

const STATE_COOKIE = 'sf_oauth';

type Hono = {
  req: { query(name: string): string | undefined; header(name: string): string | undefined; parseBody(): Promise<Record<string, unknown>> };
  header(name: string, value: string, options?: { append?: boolean }): void;
  redirect(location: string, status?: number): Response;
  html(body: string, status?: number): Response | Promise<Response>;
  json(body: unknown, status?: number): Response;
};

function cookie(name: string, value: string, options: { maxAge: number; secure: boolean }): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${options.maxAge}`,
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function csrfToken(config: LoginConfig, session: string): string {
  return createHmac('sha256', config.csrfKey).update(session).digest('base64url');
}

function validCsrf(config: LoginConfig, session: string, token: unknown): boolean {
  if (typeof token !== 'string') return false;
  const expected = Buffer.from(csrfToken(config, session));
  const actual = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Checks a key with the provider before storing it. Returns an error message, or null when the key works. */
export async function testKey(kind: KeyKind, value: string, fetchImpl: FetchLike = fetch): Promise<string | null> {
  try {
    const response =
      kind === 'anthropic'
        ? await fetchImpl('https://api.anthropic.com/v1/models?limit=1', {
            headers: { 'x-api-key': value, 'anthropic-version': '2023-06-01' },
            signal: AbortSignal.timeout(15_000),
          })
        : await fetchImpl('https://api.figma.com/v1/me', { headers: { 'X-Figma-Token': value }, signal: AbortSignal.timeout(15_000) });
    if (response.ok) return null;
    if (response.status === 401 || response.status === 403) return `${kind === 'anthropic' ? 'Anthropic' : 'Figma'} rejected this key.`;
    return `Couldn't verify the key (HTTP ${response.status}). Try again in a moment.`;
  } catch {
    return "Couldn't reach the provider to verify the key. Check the network and try again.";
  }
}

const STATUS_MESSAGES: Record<string, { text: string; ok: boolean }> = {
  'saved-anthropic': { text: 'Anthropic key saved and verified.', ok: true },
  'saved-figma': { text: 'Figma token saved and verified.', ok: true },
  'removed-anthropic': { text: 'Anthropic key removed.', ok: true },
  'removed-figma': { text: 'Figma token removed.', ok: true },
  'invalid-anthropic': { text: 'Anthropic rejected that key, so it was not saved.', ok: false },
  'invalid-figma': { text: 'Figma rejected that token, so it was not saved.', ok: false },
  unverified: { text: "The key couldn't be verified right now, so it was not saved. Try again in a moment.", ok: false },
  empty: { text: 'Paste a key before saving.', ok: false },
  expired: { text: 'Your form expired. Please try again.', ok: false },
  'saved-profile': { text: 'Saved. The Site Manager reads it from your next message on, in every chat.', ok: true },
  'cleared-profile': { text: 'About you cleared.', ok: true },
  'long-profile': { text: `About you can be at most ${MAX_PROFILE_CHARS} characters, so it was not saved.`, ok: false },
  'unsaved-profile': { text: "About you couldn't be saved right now. Try again in a moment.", ok: false },
};

type PageOptions = { user?: { name: string } | null; narrow?: boolean };

/**
 * The factory's server-rendered pages (sign-in, settings, signed out) in the
 * chat app's look: the same header, colours and theme switch. Colours come from
 * the app's shared /theme.css; /theme.js applies the saved light or dark choice.
 */
function page(title: string, body: string, options: PageOptions = {}): string {
  const nav = options.user
    ? `<span class="muted small">${escapeHtml(options.user.name)}</span><a href="/">Back to chat</a><a href="/factory/logout">Sign out</a>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Software Factory</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="stylesheet" href="/theme.css">
<script src="/theme.js"></script>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; }
  header { display: flex; align-items: center; gap: 14px; padding: 12px 20px; background: var(--panel); border-bottom: 1px solid var(--line); }
  header .brand { color: var(--ink); font-weight: 700; text-decoration: none; }
  header .spacer { flex: 1; }
  main { max-width: 640px; margin: 40px auto; padding: 0 20px 40px; }
  main.narrow { max-width: 420px; margin-top: 12vh; }
  h1 { font-size: 24px; margin: 0 0 6px; } h2 { font-size: 17px; margin: 0 0 6px; }
  .muted { color: var(--muted); } .small { font-size: 13px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 20px; margin: 16px 0; }
  .card > :last-child { margin-bottom: 0; }
  .status { padding: 10px 14px; border-radius: 8px; margin: 16px 0; }
  .ok { background: var(--ok-bg); color: var(--ok); } .err { background: var(--error-bg); color: var(--danger); }
  input[type=password] { width: 100%; padding: 9px 11px; border: 1px solid var(--field); border-radius: 8px; font: inherit; background: var(--bg); }
  input[type=password]:focus, textarea:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  textarea { width: 100%; min-height: 150px; padding: 9px 11px; border: 1px solid var(--field); border-radius: 8px; font: inherit; background: var(--bg); color: inherit; resize: vertical; }
  .button, button:not(.theme-toggle) { display: inline-flex; align-items: center; gap: 8px; margin-top: 10px; padding: 8px 14px; border: 0; border-radius: 8px; background: var(--accent); color: var(--accent-ink); font: inherit; cursor: pointer; text-decoration: none; }
  button.secondary { background: none; color: var(--danger); border: 1px solid var(--line); }
  .forms { display: flex; gap: 8px; align-items: flex-end; flex-wrap: wrap; }
  .forms form:first-child { flex: 1; min-width: 240px; }
  .row { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }
  code { background: var(--bg); padding: 1px 5px; border-radius: 4px; font-size: 13px; }
  .center { text-align: center; }
</style></head>
<body>
<header><a class="brand" href="/">Site Manager</a><span class="spacer"></span><button type="button" class="theme-toggle" data-theme-toggle>◐ System</button>${nav}</header>
<main${options.narrow ? ' class="narrow"' : ''}>${body}</main>
</body></html>`;
}

/** A short page with a message and one action (sign-in problems, signed out). */
function messagePage(title: string, message: string, action: { href: string; label: string }): string {
  return page(
    title,
    `<div class="card center"><h1>${escapeHtml(title)}</h1><p class="muted">${message}</p><a class="button" href="${action.href}">${escapeHtml(action.label)}</a></div>`,
    { narrow: true },
  );
}

const GITLAB_ICON =
  '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="m23.6 9.6-.03-.09-3.27-8.52a.85.85 0 0 0-1.62.06l-2.2 6.75H7.53L5.33 1.05a.85.85 0 0 0-1.62-.06L.43 9.5l-.03.1a6.06 6.06 0 0 0 2 7l.02.01 4.98 3.73 2.47 1.86 1.5 1.13a1 1 0 0 0 1.22 0l1.5-1.13 2.46-1.86 5.02-3.75a6.06 6.06 0 0 0 2.03-7Z"/></svg>';

function keyCard(kind: KeyKind, info: { last4: string; updatedAt: string } | undefined, csrf: string): string {
  const label = kind === 'anthropic' ? 'Anthropic API key' : 'Figma personal access token';
  const help =
    kind === 'anthropic'
      ? 'Required. The factory uses it for your chats and the sites you create or change. Create one in the <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">Anthropic Console</a>.'
      : 'Optional; only needed to build from Figma designs. In Figma: Settings → Security → Personal access tokens, with read access to file content.';
  const state = info
    ? `<p><strong>Set</strong>, ending in <code>…${escapeHtml(info.last4)}</code>, updated ${escapeHtml(new Date(info.updatedAt).toLocaleString('en-US'))}.</p>`
    : '<p><strong>Not set.</strong></p>';
  return `<div class="card"><h2>${label}</h2><p class="muted">${help}</p>${state}
<div class="forms">
<form method="post" action="/factory/settings" autocomplete="off">
  <input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="action" value="save">
  <input type="password" name="value" aria-label="${label}" placeholder="${info ? 'Paste a new key to replace it' : 'Paste your key'}" autocomplete="off" spellcheck="false">
  <button type="submit">Save and test</button>
</form>
${info ? `<form method="post" action="/factory/settings"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="action" value="remove"><button class="secondary" type="submit">Remove</button></form>` : ''}
</div>
</div>`;
}

function profileCard(text: string, csrf: string): string {
  return `<div class="card"><h2>About you</h2>
<p class="muted">Optional. Tell the Site Manager about yourself and it will keep it in mind in every chat: your role, which sites you look after, how you like answers (short, or with technical terms explained), design tastes.</p>
<form method="post" action="/factory/settings" autocomplete="off">
  <input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="kind" value="profile">
  <textarea name="value" aria-label="About you" maxlength="${MAX_PROFILE_CHARS}" placeholder="For example: I look after the gardening websites and will do design for other websites. I'm not a developer, so keep answers short and skip the code.">${escapeHtml(text)}</textarea>
  <p class="muted small">Up to ${MAX_PROFILE_CHARS} characters.</p>
  <div class="row"><button type="submit" name="action" value="save">Save</button>${text ? '<button class="secondary" type="submit" name="action" value="remove">Clear</button>' : ''}</div>
</form>
</div>`;
}

export function factoryRoutes(
  config: LoginConfig,
  options: { fetchImpl?: FetchLike; keyStore?: KeyStore; revoked?: RevokedSessions; profiles?: ProfileStore } = {},
) {
  // The address this request came in on (the gateway only lets configured ones through).
  const origin = (c: Hono) => publicUrlFor(config, c.req.header('host'));
  const secure = (c: Hono) => origin(c).startsWith('https://');
  const keyStore = options.keyStore ?? new KeyStore(keyStorePath(), config.keyStoreKey);

  const sessionFrom = (c: Hono): { token: string; user: FactoryUser; sid: string; exp: number } | null => {
    const token = readCookie(c.req.header('cookie'), SESSION_COOKIE);
    const claims = token ? verifySessionClaims(token, config.sessionKey) : null;
    if (!token || !claims || options.revoked?.isRevoked(claims.sid)) return null;
    return { token, ...claims };
  };

  return [
    registerApiRoute('/factory/login', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c: Hono) => {
        if (sessionFrom(c)) return c.redirect('/', 302);
        return c.html(
          page(
            'Sign in',
            `<div class="card center">
<h1>Site Manager</h1>
<p class="muted">Create and change the factory's websites by chatting. Sign in with your GitLab account; you need to be a member of the factory's GitLab group.</p>
<a class="button" href="/factory/login/start">${GITLAB_ICON} Sign in with GitLab</a>
</div>`,
            { narrow: true },
          ),
        );
      },
    }),

    registerApiRoute('/factory/login/start', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c: Hono) => {
        const { state, verifier, challenge } = newOAuthState();
        c.header('Set-Cookie', cookie(STATE_COOKIE, `${state}.${verifier}`, { maxAge: 600, secure: secure(c) }));
        return c.redirect(authorizeUrl(config, state, challenge, origin(c)), 302);
      },
    }),

    registerApiRoute(callbackPath, {
      method: 'GET',
      requiresAuth: false,
      handler: async (c: Hono) => {
        const stored = readCookie(c.req.header('cookie'), STATE_COOKIE)?.split('.') ?? [];
        const code = c.req.query('code');
        c.header('Set-Cookie', cookie(STATE_COOKIE, '', { maxAge: 0, secure: secure(c) }));
        if (!code || stored.length !== 2 || c.req.query('state') !== stored[0]) {
          return c.html(
            messagePage('Sign-in failed', 'The sign-in link expired or was opened in another browser.', { href: '/factory/login/start', label: 'Try again' }),
            400,
          );
        }
        try {
          const user = await completeSignIn(config, code, stored[1], options.fetchImpl, origin(c));
          const session = signSession(user, config.sessionKey, config.sessionTtlSeconds);
          console.info(`[software-factory] Signed in: ${user.id} (${user.username})`);
          c.header('Set-Cookie', cookie(SESSION_COOKIE, session, { maxAge: config.sessionTtlSeconds, secure: secure(c) }), { append: true });
          // New users go to settings first to add their Anthropic key; others straight to Studio.
          return c.redirect(keyStore.info(user.id).anthropic ? '/' : '/factory/settings?welcome=1', 302);
        } catch (error) {
          const message = error instanceof SignInError ? error.publicMessage : 'Sign-in failed. Please try again.';
          console.warn(`[software-factory] Sign-in failed: ${(error as Error).message}`);
          return c.html(messagePage('Sign-in failed', escapeHtml(message), { href: '/factory/login', label: 'Back to sign-in' }), 403);
        }
      },
    }),

    registerApiRoute('/factory/me', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c: Hono) => {
        const session = sessionFrom(c);
        if (!session) return c.json({ error: 'Not signed in' }, 401);
        const keys = keyStore.info(session.user.id);
        return c.json({ name: session.user.name, username: session.user.username, hasAnthropicKey: Boolean(keys.anthropic), hasFigmaToken: Boolean(keys.figma) });
      },
    }),

    registerApiRoute('/factory/logout', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c: Hono) => {
        // Revoke the session server-side too: Studio may still hold the token in memory.
        const session = sessionFrom(c);
        if (session) {
          options.revoked?.revoke(session.sid, session.exp);
          console.info(`[software-factory] Signed out: ${session.user.id} (${session.user.username})`);
        }
        c.header('Set-Cookie', cookie(SESSION_COOKIE, '', { maxAge: 0, secure: secure(c) }));
        return c.html(messagePage('Signed out', "You're signed out of the factory.", { href: '/factory/login/start', label: 'Sign in again' }));
      },
    }),

    registerApiRoute('/factory/settings', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c: Hono) => {
        const session = sessionFrom(c);
        if (!session) return c.redirect('/factory/login', 302);
        const info = keyStore.info(session.user.id);
        const csrf = csrfToken(config, session.token);
        // Null hides the card (no profile store, or it can't be read right now).
        const profile = options.profiles ? await options.profiles.get(session.user.id).catch(() => null) : null;
        const status = STATUS_MESSAGES[c.req.query('status') ?? ''];
        const welcome = c.req.query('welcome')
          ? '<div class="status ok">Welcome! Add your Anthropic API key to start using the factory.</div>'
          : '';
        return c.html(
          page(
            'Settings',
            `<h1>Settings</h1>
<p class="muted">Signed in as ${escapeHtml(session.user.name)} (@${escapeHtml(session.user.username)}). Your keys are only used for your own requests, stored encrypted on the factory machine, and never shown again in full.</p>
${welcome}${status ? `<div class="status ${status.ok ? 'ok' : 'err'}" role="status">${escapeHtml(status.text)}</div>` : ''}
${keyCard('anthropic', info.anthropic, csrf)}
${keyCard('figma', info.figma, csrf)}
${profile === null ? '' : profileCard(profile, csrf)}
<div class="row"><a class="button" href="/">Back to chat</a></div>`,
            { user: session.user },
          ),
        );
      },
    }),

    registerApiRoute('/factory/settings', {
      method: 'POST',
      requiresAuth: false,
      handler: async (c: Hono) => {
        const session = sessionFrom(c);
        if (!session) return c.redirect('/factory/login', 303);
        const body = await c.req.parseBody();
        if (!validCsrf(config, session.token, body.csrf)) return c.redirect('/factory/settings?status=expired', 303);
        if (body.kind === 'profile' && options.profiles) {
          const text = body.action === 'remove' ? '' : typeof body.value === 'string' ? body.value : '';
          try {
            const saved = await options.profiles.set(session.user.id, text);
            return c.redirect(`/factory/settings?status=${saved ? 'saved' : 'cleared'}-profile`, 303);
          } catch (error) {
            if (error instanceof ProfileTooLongError) return c.redirect('/factory/settings?status=long-profile', 303);
            console.warn(`[software-factory] Saving About you failed for ${session.user.id}: ${(error as Error).message}`);
            return c.redirect('/factory/settings?status=unsaved-profile', 303);
          }
        }
        const kind = body.kind === 'anthropic' || body.kind === 'figma' ? body.kind : null;
        if (!kind) return c.redirect('/factory/settings', 303);

        if (body.action === 'remove') {
          keyStore.remove(session.user.id, kind);
          return c.redirect(`/factory/settings?status=removed-${kind}`, 303);
        }
        const value = typeof body.value === 'string' ? body.value.trim() : '';
        if (!value) return c.redirect('/factory/settings?status=empty', 303);
        const problem = await testKey(kind, value, options.fetchImpl);
        if (problem) return c.redirect(`/factory/settings?status=${problem.includes('rejected') ? `invalid-${kind}` : 'unverified'}`, 303);
        keyStore.set(session.user.id, kind, value);
        return c.redirect(`/factory/settings?status=saved-${kind}`, 303);
      },
    }),
  ];
}
