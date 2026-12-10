import type { Mastra } from '@mastra/core/mastra';
import type { RequestContext } from '@mastra/core/request-context';
import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import { ownerOf } from '../auth/owner';

/**
 * Feedback on a Site Manager reply (thumbs up/down plus an optional comment),
 * stored with Mastra observability on the reply's trace, so it sits next to the
 * full record of what the agent did.
 *
 * The browser only names the conversation and the reply. The server checks the
 * conversation belongs to the signed-in person and looks up the trace itself,
 * so nobody can attach feedback to someone else's conversation.
 */

export const FEEDBACK_PATH = '/factory/feedback';
const ID = /^[A-Za-z0-9_-]{1,100}$/;

export const FeedbackRequestSchema = z.object({
  threadId: z.string().regex(ID),
  messageId: z.string().regex(ID),
  rating: z.union([z.literal(1), z.literal(-1)]),
  comment: z.string().trim().max(2000).optional(),
});
export type FeedbackRequest = z.infer<typeof FeedbackRequestSchema>;

export type FeedbackResult = { status: 200 | 401 | 404 | 501; body: Record<string, unknown> };

/** Pure logic, separate from the HTTP route for testing. */
export async function recordFeedback(
  mastra: Mastra,
  requestContext: RequestContext | undefined,
  input: FeedbackRequest,
  options: { signInRequired: boolean },
): Promise<FeedbackResult> {
  // The verified user (set by Mastra's auth), or the local user without sign-in. With sign-in on and no verified user: refused.
  const owner = ownerOf(requestContext, options.signInRequired);
  if (!owner) return { status: 401, body: { error: 'Not signed in' } };

  const observability = mastra.observability;
  if (!observability?.addFeedback) return { status: 501, body: { error: 'Feedback is not available on this server' } };

  const memory = await mastra.getAgent('siteManager').getMemory();
  if (!memory) return { status: 501, body: { error: 'The Site Manager has no memory configured' } };

  const thread = await memory.getThreadById({ threadId: input.threadId });
  // Same answer for "doesn't exist" and "isn't yours", so the route reveals nothing.
  if (!thread || thread.resourceId !== owner) {
    return { status: 404, body: { error: 'Conversation not found' } };
  }

  const { messages } = await memory.recall({ threadId: input.threadId, perPage: false });
  const message = messages.find(candidate => candidate.id === input.messageId && candidate.role === 'assistant');
  if (!message) return { status: 404, body: { error: 'Reply not found' } };
  const traceId = (message.content as { metadata?: { traceId?: unknown } })?.metadata?.traceId;

  await observability.addFeedback({
    ...(typeof traceId === 'string' ? { traceId } : {}),
    feedback: {
      feedbackSource: 'user',
      feedbackType: 'rating',
      value: input.rating,
      ...(input.comment ? { comment: input.comment } : {}),
      feedbackUserId: owner,
      metadata: { agentId: 'site-manager', threadId: input.threadId, messageId: input.messageId },
    },
  });
  return { status: 200, body: { ok: true, anchoredToTrace: typeof traceId === 'string' } };
}

export function feedbackRoute(options: { signInRequired: boolean }) {
  return registerApiRoute(FEEDBACK_PATH, {
    method: 'POST',
    handler: async c => {
      const parsed = FeedbackRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: 'Invalid feedback' }, 400);
      const result = await recordFeedback(c.get('mastra'), c.get('requestContext'), parsed.data, options);
      return c.json(result.body, result.status);
    },
  });
}
