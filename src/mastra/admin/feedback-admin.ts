import { createHash, timingSafeEqual } from 'node:crypto';
import type { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import { localGuard } from '../gateway/local-guard';
import { ADMIN_PAGE_HTML, ADMIN_PAGE_JS } from './page';
import { MAX_NOTE_LENGTH, TRIAGE_STATUSES, type TriageStatus, type TriageStore } from './triage-store';

/**
 * Feedback review for admins: a page on the Mastra server (localhost only) that
 * lists the ratings people gave Site Manager replies, filters them by positive
 * or negative and by review status, shows the whole conversation around each
 * rated reply, and lets the admin mark it reviewed or not applicable with a note.
 *
 * Locked with FACTORY_ADMIN_TOKEN: every data request must carry it as a Bearer
 * token (the page asks for it and keeps it in the tab's sessionStorage only).
 */

export const ADMIN_PREFIX = '/factory-admin';
export const ADMIN_PAGE_PATH = `${ADMIN_PREFIX}/feedback`;

// ---------------------------------------------------------------------------
// Data

/** The parts of Mastra's feedback storage this tool uses. */
export type FeedbackStorage = {
  listFeedback(args: Record<string, unknown>): Promise<{ feedback: FeedbackRecordLike[]; pagination?: { hasMore?: boolean } }>;
  getFeedbackById?(feedbackId: string): Promise<FeedbackRecordLike | null>;
  updateFeedbackReviewStatus?(args: { feedbackId: string; reviewStatus: 'needs-review' | 'reviewed' }): Promise<unknown>;
};

export type FeedbackRecordLike = {
  feedbackId?: string | null;
  timestamp: Date | string;
  traceId?: string | null;
  feedbackType: string;
  value: number | string;
  comment?: string | null;
  feedbackUserId?: string | null;
  reviewStatus?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** The parts of the Site Manager's memory this tool uses. */
export type ThreadMemory = {
  getThreadById(args: { threadId: string }): Promise<{ id: string; title?: string; resourceId: string; createdAt?: Date | string; metadata?: Record<string, unknown> } | null>;
  recall(args: { threadId: string; perPage: false }): Promise<{ messages: unknown[] }>;
};

export type Rating = 'positive' | 'negative';

export type FeedbackItem = {
  feedbackId: string;
  timestamp: string;
  rating: Rating | null;
  value: number | string;
  comment: string | null;
  userId: string | null;
  threadId: string | null;
  messageId: string | null;
  traceId: string | null;
  status: TriageStatus;
  note: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
};

export type Counts = { total: number; positive: number; negative: number } & Record<TriageStatus, number>;

const RATING_TYPES = ['rating', 'thumbs'];
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

function ratingOf(value: number | string): Rating | null {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number === 0) return null;
  return number > 0 ? 'positive' : 'negative';
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function toItem(record: FeedbackRecordLike, triage: TriageStore): FeedbackItem | null {
  if (!record.feedbackId) return null;
  const saved = triage.get(record.feedbackId);
  const metadata = record.metadata ?? {};
  return {
    feedbackId: record.feedbackId,
    timestamp: new Date(record.timestamp).toISOString(),
    rating: ratingOf(record.value),
    value: record.value,
    comment: record.comment ?? null,
    userId: record.feedbackUserId ?? null,
    threadId: text(metadata.threadId),
    messageId: text(metadata.messageId),
    traceId: record.traceId ?? null,
    // The factory's own status wins; otherwise follow Mastra's (e.g. marked reviewed in Studio).
    status: saved?.status ?? (record.reviewStatus === 'reviewed' ? 'reviewed' : 'needs-review'),
    note: saved?.note ?? '',
    reviewedAt: saved?.updatedAt ?? null,
    reviewedBy: saved?.updatedBy ?? null,
  };
}

/** Every rating, newest first. */
export async function loadRatings(storage: FeedbackStorage, triage: TriageStore): Promise<FeedbackItem[]> {
  const items: FeedbackItem[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await storage.listFeedback({
      filters: { feedbackType: RATING_TYPES },
      pagination: { page, perPage: PAGE_SIZE },
      orderBy: { field: 'timestamp', direction: 'DESC' },
    });
    for (const record of result.feedback) {
      const item = toItem(record, triage);
      if (item) items.push(item);
    }
    if (!result.pagination?.hasMore || result.feedback.length === 0) break;
  }
  return items;
}

export const ListQuerySchema = z.object({
  rating: z.enum(['all', 'positive', 'negative']).default('all'),
  status: z.enum(['all', ...TRIAGE_STATUSES]).default('needs-review'),
});
export type ListQuery = z.infer<typeof ListQuerySchema>;

export function filterItems(items: FeedbackItem[], query: ListQuery): { items: FeedbackItem[]; counts: Counts } {
  const counts: Counts = { total: items.length, positive: 0, negative: 0, 'needs-review': 0, reviewed: 0, 'not-applicable': 0 };
  for (const item of items) {
    if (item.rating) counts[item.rating]++;
    counts[item.status]++;
  }
  const filtered = items.filter(
    item => (query.rating === 'all' || item.rating === query.rating) && (query.status === 'all' || item.status === query.status),
  );
  return { items: filtered, counts };
}

// Conversation ------------------------------------------------------------

export type TranscriptPart =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; args: string; result: string | null; state: string | null };

export type TranscriptMessage = {
  id: string;
  role: 'user' | 'assistant';
  createdAt: string | null;
  model: string | null;
  parts: TranscriptPart[];
};

const MAX_TOOL_TEXT = 6000;

function preview(value: unknown): string {
  if (value === undefined) return '';
  let json: string;
  try {
    json = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    json = String(value);
  }
  return json.length > MAX_TOOL_TEXT ? `${json.slice(0, MAX_TOOL_TEXT)}\n… (${json.length - MAX_TOOL_TEXT} more characters)` : json;
}

/** A stored message as the admin page shows it: text, and tool calls with their input and result. */
export function toTranscriptMessage(raw: unknown): TranscriptMessage | null {
  const message = raw as { id?: string; role?: string; createdAt?: Date | string; content?: unknown };
  if (!message?.id || (message.role !== 'user' && message.role !== 'assistant')) return null;
  const content = message.content as { parts?: unknown[]; content?: unknown; metadata?: Record<string, unknown> } | string | undefined;
  const parts: TranscriptPart[] = [];
  if (typeof content === 'string') {
    parts.push({ kind: 'text', text: content });
  } else if (content) {
    for (const rawPart of content.parts ?? []) {
      const part = rawPart as { type?: string; text?: string; toolInvocation?: Record<string, unknown> };
      if (part.type === 'text' && part.text) parts.push({ kind: 'text', text: part.text });
      else if (part.type === 'tool-invocation' && part.toolInvocation) {
        const call = part.toolInvocation;
        parts.push({
          kind: 'tool',
          name: String(call.toolName ?? 'tool'),
          args: preview(call.args),
          result: call.result === undefined ? null : preview(call.result),
          state: text(call.state),
        });
      }
    }
    if (parts.length === 0 && typeof content.content === 'string' && content.content) parts.push({ kind: 'text', text: content.content });
  }
  const metadata = typeof content === 'object' && content ? (content.metadata ?? {}) : {};
  return {
    id: message.id,
    role: message.role,
    createdAt: message.createdAt ? new Date(message.createdAt).toISOString() : null,
    model: text(metadata.modelId),
    parts,
  };
}

export type FeedbackDetail = {
  item: FeedbackItem;
  thread: { id: string; title: string | null; owner: string; createdAt: string | null; hiddenAt: string | null } | null;
  messages: TranscriptMessage[];
  /** Model that wrote the rated reply. */
  model: string | null;
};

export async function feedbackDetail(
  storage: FeedbackStorage,
  memory: ThreadMemory | null,
  triage: TriageStore,
  feedbackId: string,
): Promise<FeedbackDetail | null> {
  let item: FeedbackItem | null;
  if (storage.getFeedbackById) {
    const record = await storage.getFeedbackById(feedbackId);
    item = record ? toItem(record, triage) : null;
  } else {
    item = (await loadRatings(storage, triage)).find(candidate => candidate.feedbackId === feedbackId) ?? null;
  }
  if (!item) return null;

  const thread = item.threadId && memory ? await memory.getThreadById({ threadId: item.threadId }) : null;
  const messages = thread && memory
    ? (await memory.recall({ threadId: thread.id, perPage: false })).messages.map(toTranscriptMessage).filter((m): m is TranscriptMessage => m !== null)
    : [];
  return {
    item,
    thread: thread
      ? {
          id: thread.id,
          title: thread.title ?? null,
          owner: thread.resourceId,
          createdAt: thread.createdAt ? new Date(thread.createdAt).toISOString() : null,
          // Deleted by its owner in the chat app: hidden from them, kept for review.
          hiddenAt: typeof thread.metadata?.hiddenAt === 'string' ? thread.metadata.hiddenAt : null,
        }
      : null,
    messages,
    model: messages.find(message => message.id === item.messageId)?.model ?? null,
  };
}

export const TriageBodySchema = z.object({
  status: z.enum(TRIAGE_STATUSES),
  note: z.string().max(MAX_NOTE_LENGTH).default(''),
});

/** Saves the factory's status and note, and mirrors it to Mastra so Studio shows the same. */
export async function saveTriage(
  storage: FeedbackStorage,
  triage: TriageStore,
  feedbackId: string,
  body: z.infer<typeof TriageBodySchema>,
  by: string,
) {
  const saved = triage.set(feedbackId, { status: body.status, note: body.note.trim(), by });
  let mirrored = false;
  if (storage.updateFeedbackReviewStatus) {
    try {
      await storage.updateFeedbackReviewStatus({ feedbackId, reviewStatus: body.status === 'needs-review' ? 'needs-review' : 'reviewed' });
      mirrored = true;
    } catch (error) {
      console.warn(`[feedback-admin] Couldn't update Mastra's review status for ${feedbackId}: ${(error as Error).message}`);
    }
  }
  return { triage: saved, mirroredToMastra: mirrored };
}

// ---------------------------------------------------------------------------
// HTTP

/** Constant-time comparison of the Bearer token with the admin token. */
export function isAdminRequest(authorization: string | undefined, adminToken: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? '');
  if (!match) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(match[1]!.trim()), digest(adminToken));
}

type AdminRouteOptions = {
  admin: { token: string; userId: string };
  triage: TriageStore;
  /** Origins the Mastra server is reached by (localhost only). */
  allowedOrigins: string[];
  allowedHosts: string[];
};

type HonoContext = {
  req: { url: string; header(name: string): string | undefined; param(name: string): string | undefined; query(name: string): string | undefined; json(): Promise<unknown> };
  get(key: 'mastra'): Mastra;
  json(body: unknown, status?: number): Response;
  body(body: string, status?: number, headers?: Record<string, string>): Response;
};

const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

async function observabilityStorage(mastra: Mastra): Promise<FeedbackStorage | null> {
  const store = await mastra.getStorage()?.getStore('observability');
  return (store as unknown as FeedbackStorage | undefined) ?? null;
}

async function siteManagerMemory(mastra: Mastra): Promise<ThreadMemory | null> {
  const memory = await mastra.getAgent('siteManager').getMemory();
  return (memory as unknown as ThreadMemory | undefined) ?? null;
}

const FEEDBACK_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export function feedbackAdminRoutes(options: AdminRouteOptions) {
  // Mastra skips its server middleware for public routes, so the Host/Origin checks run here.
  const guard = localGuard({ allowedHosts: options.allowedHosts, allowedOrigins: options.allowedOrigins });
  const blocked = async (c: HonoContext): Promise<Response | null> => {
    let passed = false;
    const refusal = await guard(c, async () => {
      passed = true;
    });
    return passed ? null : (refusal ?? new Response('Refused', { status: 403 }));
  };

  /** Wraps a data handler: local checks, then the admin token. */
  const api =
    (handler: (c: HonoContext, storage: FeedbackStorage) => Promise<Response>) =>
    async (c: HonoContext): Promise<Response> => {
      const refusal = await blocked(c);
      if (refusal) return refusal;
      if (!isAdminRequest(c.req.header('authorization'), options.admin.token)) return c.json({ error: 'Admin token required' }, 401);
      const storage = await observabilityStorage(c.get('mastra'));
      if (!storage) return c.json({ error: 'Observability storage is not configured' }, 501);
      return handler(c, storage);
    };

  const page = (content: string, type: string) => async (c: HonoContext) =>
    (await blocked(c)) ?? c.body(content, 200, { ...PAGE_HEADERS, 'content-type': type });

  return [
    registerApiRoute(ADMIN_PAGE_PATH, { method: 'GET', requiresAuth: false, handler: page(ADMIN_PAGE_HTML, 'text/html; charset=utf-8') as never }),
    registerApiRoute(`${ADMIN_PREFIX}/feedback.js`, {
      method: 'GET',
      requiresAuth: false,
      handler: page(ADMIN_PAGE_JS, 'text/javascript; charset=utf-8') as never,
    }),
    registerApiRoute(`${ADMIN_PREFIX}/api/feedback`, {
      method: 'GET',
      requiresAuth: false,
      handler: api(async (c, storage) => {
        const query = ListQuerySchema.safeParse({ rating: c.req.query('rating') || undefined, status: c.req.query('status') || undefined });
        if (!query.success) return c.json({ error: 'Invalid filter' }, 400);
        return c.json(filterItems(await loadRatings(storage, options.triage), query.data));
      }) as never,
    }),
    registerApiRoute(`${ADMIN_PREFIX}/api/feedback/:feedbackId`, {
      method: 'GET',
      requiresAuth: false,
      handler: api(async (c, storage) => {
        const feedbackId = c.req.param('feedbackId') ?? '';
        if (!FEEDBACK_ID.test(feedbackId)) return c.json({ error: 'Invalid feedback ID' }, 400);
        const detail = await feedbackDetail(storage, await siteManagerMemory(c.get('mastra')), options.triage, feedbackId);
        return detail ? c.json(detail) : c.json({ error: 'Feedback not found' }, 404);
      }) as never,
    }),
    registerApiRoute(`${ADMIN_PREFIX}/api/feedback/:feedbackId/triage`, {
      method: 'PUT',
      requiresAuth: false,
      handler: api(async (c, storage) => {
        const feedbackId = c.req.param('feedbackId') ?? '';
        if (!FEEDBACK_ID.test(feedbackId)) return c.json({ error: 'Invalid feedback ID' }, 400);
        const body = TriageBodySchema.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: 'Invalid review' }, 400);
        if (storage.getFeedbackById && !(await storage.getFeedbackById(feedbackId))) return c.json({ error: 'Feedback not found' }, 404);
        return c.json(await saveTriage(storage, options.triage, feedbackId, body.data, options.admin.userId));
      }) as never,
    }),
  ];
}
