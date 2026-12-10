import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import { hostsFor, localOrigins } from '../gateway/local-guard';
import {
  type FeedbackRecordLike,
  type FeedbackStorage,
  type ThreadMemory,
  feedbackAdminRoutes,
  filterItems,
  isAdminRequest,
  loadRatings,
  toTranscriptMessage,
} from './feedback-admin';
import { ADMIN_PAGE_JS } from './page';
import { TriageStore } from './triage-store';

const root = mkdtempSync(join(tmpdir(), 'factory-admin-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const store = () => new TriageStore(join(root, `triage-${Math.random()}.json`));

const TOKEN = 'a'.repeat(48);

function fakeStorage(records: FeedbackRecordLike[]) {
  const reviewUpdates: { feedbackId: string; reviewStatus: string }[] = [];
  const storage: FeedbackStorage = {
    async listFeedback(args) {
      const { page, perPage } = (args.pagination ?? {}) as { page: number; perPage: number };
      const slice = records.slice(page * perPage, (page + 1) * perPage);
      return { feedback: slice, pagination: { hasMore: (page + 1) * perPage < records.length } };
    },
    async getFeedbackById(id) {
      return records.find(record => record.feedbackId === id) ?? null;
    },
    async updateFeedbackReviewStatus(args) {
      reviewUpdates.push(args);
      return {};
    },
  };
  return { storage, reviewUpdates };
}

const record = (id: string, value: number, extra: Partial<FeedbackRecordLike> = {}): FeedbackRecordLike => ({
  feedbackId: id,
  timestamp: new Date('2026-12-01T12:00:00Z'),
  traceId: `trace-${id}`,
  feedbackType: 'rating',
  value,
  comment: null,
  feedbackUserId: 'gitlab:7',
  reviewStatus: 'needs-review',
  metadata: { threadId: 'thread-1', messageId: 'reply-1' },
  ...extra,
});

const memory: ThreadMemory = {
  async getThreadById({ threadId }) {
    return threadId === 'thread-1' ? { id: 'thread-1', title: 'Plant site', resourceId: 'gitlab:7' } : null;
  },
  async recall() {
    return {
      messages: [
        { id: 'q-1', role: 'user', createdAt: new Date(), content: { format: 2, parts: [{ type: 'text', text: 'Give me the page' }] } },
        {
          id: 'reply-1',
          role: 'assistant',
          createdAt: new Date(),
          content: {
            format: 2,
            metadata: { modelId: 'qwen3:8b' },
            parts: [
              { type: 'tool-invocation', toolInvocation: { toolName: 'get_site_status', args: { projectPath: 'g/p' }, result: { siteUrl: 'http://x' }, state: 'result' } },
              { type: 'step-start' },
              { type: 'text', text: '<img src=x onerror=alert(1)> https://x' },
            ],
          },
        },
      ],
    };
  },
};

describe('feedback review data', () => {
  it('reads every page of ratings and works out each status', async () => {
    const triage = store();
    triage.set('f-2', { status: 'not-applicable', note: 'Test message', by: 'factory-admin' });
    const records = Array.from({ length: 130 }, (_, i) => record(`f-${i}`, i % 3 === 0 ? -1 : 1));
    records[5] = record('f-5', 1, { reviewStatus: 'reviewed' }); // marked in Studio
    const items = await loadRatings(fakeStorage(records).storage, triage);
    expect(items).toHaveLength(130);
    expect(items.find(item => item.feedbackId === 'f-2')).toMatchObject({ status: 'not-applicable', note: 'Test message' });
    expect(items.find(item => item.feedbackId === 'f-5')?.status).toBe('reviewed');
    expect(items.find(item => item.feedbackId === 'f-3')).toMatchObject({ rating: 'negative', status: 'needs-review', threadId: 'thread-1' });
  });

  it('filters by rating and status, and counts everything', async () => {
    const triage = store();
    triage.set('b', { status: 'reviewed', note: '', by: 'admin' });
    const items = await loadRatings(fakeStorage([record('a', 1), record('b', -1), record('c', -1)]).storage, triage);
    const { items: negativeOpen, counts } = filterItems(items, { rating: 'negative', status: 'needs-review' });
    expect(negativeOpen.map(item => item.feedbackId)).toEqual(['c']);
    expect(counts).toEqual({ total: 3, positive: 1, negative: 2, 'needs-review': 2, reviewed: 1, 'not-applicable': 0 });
    expect(filterItems(items, { rating: 'all', status: 'all' }).items).toHaveLength(3);
  });

  it('turns stored messages into a readable transcript', async () => {
    const [, reply] = (await memory.recall({ threadId: 'thread-1', perPage: false })).messages;
    const message = toTranscriptMessage(reply)!;
    expect(message.model).toBe('qwen3:8b');
    expect(message.parts[0]).toMatchObject({ kind: 'tool', name: 'get_site_status' });
    expect(message.parts[0]).toHaveProperty('result', expect.stringContaining('http://x'));
    expect(message.parts[1]).toEqual({ kind: 'text', text: '<img src=x onerror=alert(1)> https://x' });
  });

  it('keeps notes across restarts', () => {
    const path = join(root, 'persist.json');
    new TriageStore(path).set('f-1', { status: 'reviewed', note: 'Fixed the link rule', by: 'admin' });
    expect(new TriageStore(path).get('f-1')).toMatchObject({ status: 'reviewed', note: 'Fixed the link rule', updatedBy: 'admin' });
  });

  it('accepts only the admin token', () => {
    expect(isAdminRequest(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAdminRequest(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(isAdminRequest(undefined, TOKEN)).toBe(false);
    expect(isAdminRequest(TOKEN, TOKEN)).toBe(false);
  });

  it('never inserts conversation text as HTML on the page', () => {
    expect(ADMIN_PAGE_JS).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});

describe('feedback review routes', () => {
  function app(records: FeedbackRecordLike[]) {
    const triage = store();
    const { storage, reviewUpdates } = fakeStorage(records);
    const mastra = {
      getStorage: () => ({ getStore: async () => storage }),
      getAgent: () => ({ getMemory: async () => memory }),
    };
    const hono = new Hono();
    hono.use('*', async (c, next) => {
      c.set('mastra' as never, mastra as never);
      await next();
    });
    const origins = localOrigins(4111);
    for (const route of feedbackAdminRoutes({ admin: { token: TOKEN, userId: 'factory-admin' }, triage, allowedOrigins: origins, allowedHosts: hostsFor(origins) })) {
      const { method, path, handler } = route as unknown as { method: string; path: string; handler: Parameters<typeof hono.on>[2] };
      hono.on(method, path, handler);
    }
    return { hono, triage, reviewUpdates };
  }
  const base = 'http://localhost:4111/factory-admin';
  const auth = { authorization: `Bearer ${TOKEN}` };

  it('serves the page, but data only with the admin token', async () => {
    const { hono } = app([record('f-1', -1)]);
    const page = await hono.request(`${base}/feedback`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect((await hono.request(`${base}/api/feedback`)).status).toBe(401);
    expect((await hono.request(`${base}/api/feedback`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const list = await hono.request(`${base}/api/feedback?rating=negative`, { headers: auth });
    expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it('refuses other hosts and cross-site requests even with the token', async () => {
    const { hono } = app([record('f-1', -1)]);
    expect((await hono.request('http://evil.example:4111/factory-admin/api/feedback', { headers: auth })).status).toBe(421);
    expect((await hono.request(`${base}/api/feedback`, { headers: { ...auth, origin: 'https://evil.example' } })).status).toBe(403);
    expect((await hono.request(`${base}/api/feedback?rating=bogus`, { headers: auth })).status).toBe(400);
  });

  it('shows the whole conversation around the rated reply', async () => {
    const { hono } = app([record('f-1', -1, { comment: 'Wrong link' })]);
    const response = await hono.request(`${base}/api/feedback/f-1`, { headers: auth });
    const detail = (await response.json()) as { item: { comment: string }; model: string; thread: { title: string }; messages: { id: string }[] };
    expect(detail.item.comment).toBe('Wrong link');
    expect(detail.model).toBe('qwen3:8b');
    expect(detail.thread.title).toBe('Plant site');
    expect(detail.messages.map(message => message.id)).toEqual(['q-1', 'reply-1']);
    expect((await hono.request(`${base}/api/feedback/missing`, { headers: auth })).status).toBe(404);
  });

  it('marks feedback not applicable with a note, and tells Mastra it was reviewed', async () => {
    const { hono, triage, reviewUpdates } = app([record('f-1', -1)]);
    const put = (body: unknown) =>
      hono.request(`${base}/api/feedback/f-1/triage`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await put({ status: 'not-applicable', note: '  Tester typo  ' })).status).toBe(200);
    expect(triage.get('f-1')).toMatchObject({ status: 'not-applicable', note: 'Tester typo', updatedBy: 'factory-admin' });
    expect(reviewUpdates).toEqual([{ feedbackId: 'f-1', reviewStatus: 'reviewed' }]);

    await put({ status: 'needs-review', note: '' });
    expect(reviewUpdates.at(-1)).toEqual({ feedbackId: 'f-1', reviewStatus: 'needs-review' });
    expect((await put({ status: 'done' })).status).toBe(400);
    expect(
      (await hono.request(`${base}/api/feedback/nope/triage`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: '{"status":"reviewed"}' })).status,
    ).toBe(404);
  });
});
