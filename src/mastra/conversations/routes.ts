import type { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { ownerOf } from '../auth/owner';

/**
 * The chat app's conversations: list, open and delete your own Site Manager
 * conversations.
 *
 * Deleting is a soft delete: the conversation is only hidden from its owner
 * (metadata.hiddenAt / hiddenBy). Its messages, traces, feedback and workflow
 * runs all stay, so admins can still review them in Studio and on the feedback
 * review page. The chat app only reaches conversations through these routes
 * (see gateway/proxy.ts), so a hidden conversation can't be opened again by ID.
 */

export const CONVERSATIONS_PATH = '/factory/conversations';
const ID = /^[A-Za-z0-9_-]{1,100}$/;

type ThreadRecord = { id: string; title?: string; resourceId: string; createdAt?: Date | string; updatedAt?: Date | string; metadata?: Record<string, unknown> };

/** The parts of the Site Manager's memory these routes use. */
export type ConversationMemory = {
  getThreadById(args: { threadId: string }): Promise<ThreadRecord | null>;
  listThreads(args: Record<string, unknown>): Promise<{ threads: ThreadRecord[] }>;
  recall(args: { threadId: string; resourceId?: string; perPage: false }): Promise<{ messages: unknown[] }>;
  updateThread(args: { id: string; title: string; metadata: Record<string, unknown> }): Promise<unknown>;
};

export const isHidden = (thread: { metadata?: Record<string, unknown> } | null | undefined) => Boolean(thread?.metadata?.hiddenAt);

const iso = (value: Date | string | undefined) => (value ? new Date(value).toISOString() : undefined);

export async function listConversations(memory: ConversationMemory, owner: string) {
  const { threads } = await memory.listThreads({ filter: { resourceId: owner }, perPage: false, orderBy: { field: 'updatedAt', direction: 'DESC' } });
  return threads
    .filter(thread => !isHidden(thread))
    .map(thread => ({ id: thread.id, title: thread.title ?? '', createdAt: iso(thread.createdAt), updatedAt: iso(thread.updatedAt) }));
}

/** The owner's visible conversation, or null (missing, someone else's, or hidden: all look the same). */
export async function visibleConversation(memory: ConversationMemory, owner: string, threadId: string): Promise<ThreadRecord | null> {
  if (!ID.test(threadId)) return null;
  const thread = await memory.getThreadById({ threadId });
  return thread && thread.resourceId === owner && !isHidden(thread) ? thread : null;
}

export async function hideConversation(memory: ConversationMemory, thread: ThreadRecord, by: string, now = new Date()): Promise<void> {
  await memory.updateThread({
    id: thread.id,
    title: thread.title ?? '',
    metadata: { ...(thread.metadata ?? {}), hiddenAt: now.toISOString(), hiddenBy: by },
  });
}

async function siteManagerMemory(mastra: Mastra): Promise<ConversationMemory | null> {
  return ((await mastra.getAgent('siteManager').getMemory()) as unknown as ConversationMemory | undefined) ?? null;
}

export function conversationRoutes(options: { signInRequired: boolean }) {
  const notFound = { error: 'Conversation not found' };
  const notSignedIn = { error: 'Not signed in' };
  return [
    registerApiRoute(CONVERSATIONS_PATH, {
      method: 'GET',
      handler: async c => {
        const owner = ownerOf(c.get('requestContext'), options.signInRequired);
        if (!owner) return c.json(notSignedIn, 401);
        const memory = await siteManagerMemory(c.get('mastra'));
        if (!memory) return c.json({ threads: [] });
        return c.json({ threads: await listConversations(memory, owner) });
      },
    }),
    registerApiRoute(`${CONVERSATIONS_PATH}/:threadId/messages`, {
      method: 'GET',
      handler: async c => {
        const owner = ownerOf(c.get('requestContext'), options.signInRequired);
        if (!owner) return c.json(notSignedIn, 401);
        const memory = await siteManagerMemory(c.get('mastra'));
        const thread = memory ? await visibleConversation(memory, owner, c.req.param('threadId')) : null;
        if (!memory || !thread) return c.json(notFound, 404);
        const { messages } = await memory.recall({ threadId: thread.id, resourceId: owner, perPage: false });
        return c.json({ messages });
      },
    }),
    registerApiRoute(`${CONVERSATIONS_PATH}/:threadId`, {
      method: 'DELETE',
      handler: async c => {
        const owner = ownerOf(c.get('requestContext'), options.signInRequired);
        if (!owner) return c.json(notSignedIn, 401);
        const memory = await siteManagerMemory(c.get('mastra'));
        const thread = memory ? await visibleConversation(memory, owner, c.req.param('threadId')) : null;
        if (!memory || !thread) return c.json(notFound, 404);
        await hideConversation(memory, thread, owner);
        console.info(`[software-factory] Conversation ${thread.id} hidden by ${owner} (kept on the server)`);
        return c.json({ ok: true, hidden: true });
      },
    }),
  ];
}
