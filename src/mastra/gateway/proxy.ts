/**
 * What the network may reach of the Mastra API: chatting with the Site Manager
 * and listing, opening or deleting (hiding) your own Site Manager conversations. Everything else
 * (other agents, workflows, tools, Studio, logs, traces, storage) is refused by
 * the gateway. Mastra itself only listens on localhost, refuses cross-site
 * browser requests and unknown Host names (gateway/local-guard.ts), and with
 * sign-in requires the session the gateway forwards.
 */

import { MODEL_CONTEXT_KEY, isFactoryModel } from '../factory/models';

export const AGENT_ID = 'site-manager';
const ID = '[A-Za-z0-9_-]{1,100}';

/** upstream: where Mastra serves it, if not at the same path. */
type Rule = { method: string; pattern: RegExp; body?: BodyKind; upstream?: (pathname: string) => string };
type BodyKind = 'chat' | 'feedback' | 'observe' | 'none';

/** The chat app's conversations, served by the factory's routes in conversations/routes.ts (which skip hidden ones). */
const toConversations = (pathname: string) => pathname.replace(/^\/api\/conversations/, '/factory/conversations');

const RULES: Rule[] = [
  { method: 'POST', pattern: new RegExp(`^/api/agents/${AGENT_ID}/stream$`), body: 'chat' },
  { method: 'POST', pattern: new RegExp(`^/api/agents/${AGENT_ID}/runs/${ID}/abort$`), body: 'none' },
  // Reconnect to a running reply after a page refresh. Mastra checks the run is the caller's.
  { method: 'POST', pattern: new RegExp(`^/api/agents/${AGENT_ID}/observe$`), body: 'observe' },
  // Your conversations: list, open, and delete (which only hides it; see conversations/routes.ts).
  // Mastra's own memory routes aren't reachable, so a hidden conversation can't be opened by ID.
  { method: 'GET', pattern: /^\/api\/conversations$/, upstream: toConversations },
  { method: 'GET', pattern: new RegExp(`^/api/conversations/${ID}/messages$`), upstream: toConversations },
  { method: 'DELETE', pattern: new RegExp(`^/api/conversations/${ID}$`), upstream: toConversations },
  // Feedback on a reply, recorded by the Mastra route in feedback/route.ts.
  { method: 'POST', pattern: /^\/api\/feedback$/, body: 'feedback', upstream: () => '/factory/feedback' },
];

/** No query parameters are passed through: the factory's routes take none. */
const ALLOWED_QUERY = new Set<string>();

export const MAX_CHAT_BODY_BYTES = 256_000;

export type ProxyDecision =
  | { allowed: true; path: string; query: string; body: BodyKind | undefined }
  | { allowed: false; status: number; reason: string };

export function decide(method: string, pathname: string, search: URLSearchParams): ProxyDecision {
  const rule = RULES.find(candidate => candidate.method === method && candidate.pattern.test(pathname));
  if (!rule) return { allowed: false, status: 404, reason: 'Not available' };

  const query = new URLSearchParams();
  for (const [key, value] of search) if (ALLOWED_QUERY.has(key)) query.set(key, value);
  return { allowed: true, path: rule.upstream ? rule.upstream(pathname) : pathname, query: query.toString(), body: rule.body };
}

type ChatMessage = { role: 'user'; content: string };

/**
 * Rebuilds a chat request with only what the app needs: the new message, the
 * conversation ID, a run ID, and the chosen model (only from the factory's
 * list). Options like instructions, tools or other request context values
 * can't be passed through. The conversation's owner is set by
 * Mastra from the signed-in user, not from the request.
 */
export function sanitizeChatBody(raw: unknown): { ok: true; body: string } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'Invalid request' };
  const input = raw as Record<string, unknown>;

  let messages: ChatMessage[];
  if (typeof input.messages === 'string') messages = [{ role: 'user', content: input.messages }];
  else if (Array.isArray(input.messages)) {
    messages = [];
    for (const message of input.messages) {
      if (!message || typeof message !== 'object') return { ok: false, reason: 'Invalid message' };
      const { role, content } = message as Record<string, unknown>;
      if (role !== 'user' || typeof content !== 'string') return { ok: false, reason: 'Only user text messages are accepted' };
      messages.push({ role: 'user', content });
    }
  } else return { ok: false, reason: 'Missing message' };
  if (messages.length === 0 || messages.length > 5) return { ok: false, reason: 'Send one message at a time' };
  if (messages.some(message => message.content.length === 0 || message.content.length > 20_000)) return { ok: false, reason: 'Message is empty or too long' };

  const memory = input.memory as Record<string, unknown> | undefined;
  const thread = typeof memory?.thread === 'string' ? memory.thread : typeof (memory?.thread as { id?: unknown })?.id === 'string' ? ((memory!.thread as { id: string }).id) : null;
  if (!thread || !new RegExp(`^${ID}$`).test(thread)) return { ok: false, reason: 'Missing or invalid conversation ID' };

  // Only used in single-user mode: with sign-in, Mastra replaces it with the signed-in person's ID.
  const resource = typeof memory?.resource === 'string' && /^[A-Za-z0-9_:.-]{1,100}$/.test(memory.resource) ? memory.resource : undefined;
  const runId = typeof input.runId === 'string' && new RegExp(`^${ID}$`).test(input.runId) ? input.runId : undefined;

  const requestedModel = (input.requestContext as Record<string, unknown> | undefined)?.[MODEL_CONTEXT_KEY];
  if (requestedModel !== undefined && !isFactoryModel(requestedModel)) return { ok: false, reason: 'Unknown model' };
  const requestContext = requestedModel !== undefined ? { [MODEL_CONTEXT_KEY]: requestedModel } : undefined;

  return {
    ok: true,
    body: JSON.stringify({
      messages,
      memory: { thread, ...(resource ? { resource } : {}) },
      ...(runId ? { runId } : {}),
      ...(requestContext ? { requestContext } : {}),
    }),
  };
}

/** Response headers passed back from Mastra. */
export const PASSED_RESPONSE_HEADERS = ['content-type', 'cache-control', 'x-mastra-run-id'];

/** Rebuilds a reconnect request: the run ID and, optionally, where to resume. */
export function sanitizeObserveBody(raw: unknown): { ok: true; body: string } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'Invalid request' };
  const { runId, offset } = raw as Record<string, unknown>;
  if (typeof runId !== 'string' || !new RegExp(`^${ID}$`).test(runId)) return { ok: false, reason: 'Invalid run ID' };
  if (offset !== undefined && !(Number.isInteger(offset) && (offset as number) >= 0)) return { ok: false, reason: 'Invalid offset' };
  return { ok: true, body: JSON.stringify({ runId, ...(offset !== undefined ? { offset } : {}) }) };
}

/** Rebuilds a feedback request: conversation, reply, rating and comment only. */
export function sanitizeFeedbackBody(raw: unknown): { ok: true; body: string } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'Invalid request' };
  const { threadId, messageId, rating, comment } = raw as Record<string, unknown>;
  const id = new RegExp(`^${ID}$`);
  if (typeof threadId !== 'string' || !id.test(threadId) || typeof messageId !== 'string' || !id.test(messageId)) {
    return { ok: false, reason: 'Invalid conversation or reply' };
  }
  if (rating !== 1 && rating !== -1) return { ok: false, reason: 'Rating must be 1 or -1' };
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > 2000)) return { ok: false, reason: 'Comment too long' };
  const text = typeof comment === 'string' ? comment.trim() : '';
  return { ok: true, body: JSON.stringify({ threadId, messageId, rating, ...(text ? { comment: text } : {}) }) };
}
