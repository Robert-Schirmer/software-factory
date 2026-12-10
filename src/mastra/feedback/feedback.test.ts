import type { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { describe, expect, it } from 'vitest';
import { decide, sanitizeFeedbackBody } from '../gateway/proxy';
import { FeedbackRequestSchema, recordFeedback } from './route';

/** Fake Mastra: thread-1 owned by gitlab:7 and local-1 owned by the single local user, each with one reply on trace-abc. */
function fakeMastra(options: { addFeedback?: boolean } = {}) {
  const recorded: unknown[] = [];
  const memory = {
    getThreadById: async ({ threadId }: { threadId: string }) =>
      threadId === 'thread-1' ? { id: 'thread-1', resourceId: 'gitlab:7' } : threadId === 'local-1' ? { id: 'local-1', resourceId: 'local' } : null,
    recall: async () => ({
      messages: [
        { id: 'msg-user', role: 'user', content: { parts: [] } },
        { id: 'msg-reply', role: 'assistant', content: { parts: [], metadata: { traceId: 'trace-abc' } } },
      ],
    }),
  };
  const mastra = {
    observability: options.addFeedback === false ? {} : { addFeedback: async (args: unknown) => void recorded.push(args) },
    getAgent: () => ({ getMemory: async () => memory }),
  } as unknown as Mastra;
  return { mastra, recorded };
}

const as = (resourceId?: string) => {
  const context = new RequestContext();
  if (resourceId) context.set(MASTRA_RESOURCE_ID_KEY, resourceId);
  return context;
};
const SIGN_IN = { signInRequired: true };
const SINGLE_USER = { signInRequired: false };
const vote = { threadId: 'thread-1', messageId: 'msg-reply', rating: -1 as const, comment: 'The plan missed the FAQ page.' };

describe('recordFeedback', () => {
  it("stores the rating on the reply's trace, with who gave it", async () => {
    const { mastra, recorded } = fakeMastra();
    expect(await recordFeedback(mastra, as('gitlab:7'), vote, SIGN_IN)).toEqual({ status: 200, body: { ok: true, anchoredToTrace: true } });
    expect(recorded).toEqual([
      {
        traceId: 'trace-abc',
        feedback: {
          feedbackSource: 'user',
          feedbackType: 'rating',
          value: -1,
          comment: 'The plan missed the FAQ page.',
          feedbackUserId: 'gitlab:7',
          metadata: { agentId: 'site-manager', threadId: 'thread-1', messageId: 'msg-reply' },
        },
      },
    ]);
  });

  it("answers 'not found' for someone else's conversation, without recording anything", async () => {
    const { mastra, recorded } = fakeMastra();
    expect((await recordFeedback(mastra, as('gitlab:8'), vote, SIGN_IN)).status).toBe(404);
    expect((await recordFeedback(mastra, as('gitlab:7'), { ...vote, threadId: 'thread-2' }, SIGN_IN)).status).toBe(404);
    expect(recorded).toHaveLength(0);
  });

  it('only accepts feedback on replies that exist in the conversation', async () => {
    const { mastra, recorded } = fakeMastra();
    expect((await recordFeedback(mastra, as('gitlab:7'), { ...vote, messageId: 'msg-user' }, SIGN_IN)).status).toBe(404);
    expect((await recordFeedback(mastra, as('gitlab:7'), { ...vote, messageId: 'nope' }, SIGN_IN)).status).toBe(404);
    expect(recorded).toHaveLength(0);
  });

  it('works in single-user mode, on the local user\'s conversations only', async () => {
    const { mastra, recorded } = fakeMastra();
    expect((await recordFeedback(mastra, as(), { ...vote, threadId: 'local-1', rating: 1, comment: undefined }, SINGLE_USER)).status).toBe(200);
    expect((await recordFeedback(mastra, as(), vote, SINGLE_USER)).status).toBe(404);
    expect(recorded).toHaveLength(1);
  });

  it('refuses without a verified user when sign-in is on (never acts as the local user)', async () => {
    const { mastra, recorded } = fakeMastra();
    expect((await recordFeedback(mastra, as(), { ...vote, threadId: 'local-1' }, SIGN_IN)).status).toBe(401);
    expect(recorded).toHaveLength(0);
  });

  it('reports when feedback is not available', async () => {
    expect((await recordFeedback(fakeMastra({ addFeedback: false }).mastra, as('gitlab:7'), vote, SIGN_IN)).status).toBe(501);
  });

  it('validates requests', () => {
    expect(FeedbackRequestSchema.safeParse({ ...vote, rating: 5 }).success).toBe(false);
    expect(FeedbackRequestSchema.safeParse({ ...vote, comment: 'x'.repeat(2001) }).success).toBe(false);
  });
});

describe('feedback through the gateway', () => {
  it('forwards POST /api/feedback to the Mastra feedback route only', () => {
    expect(decide('POST', '/api/feedback', new URLSearchParams())).toMatchObject({ allowed: true, path: '/factory/feedback', body: 'feedback' });
    expect(decide('GET', '/api/feedback', new URLSearchParams()).allowed).toBe(false);
  });

  it('rebuilds the body from known fields', () => {
    expect(sanitizeFeedbackBody({ ...vote, traceId: 'someone-elses-trace', userId: 'admin' })).toEqual({
      ok: true,
      body: JSON.stringify({ threadId: 'thread-1', messageId: 'msg-reply', rating: -1, comment: 'The plan missed the FAQ page.' }),
    });
    expect(sanitizeFeedbackBody({ ...vote, rating: 0 }).ok).toBe(false);
    expect(sanitizeFeedbackBody({ ...vote, threadId: '../x' }).ok).toBe(false);
  });
});
