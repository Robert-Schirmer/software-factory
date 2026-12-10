import { describe, expect, it } from 'vitest';
import { type ConversationMemory, hideConversation, isHidden, listConversations, visibleConversation } from './routes';

function fakeMemory() {
  const threads = new Map<string, { id: string; title?: string; resourceId: string; updatedAt?: string; metadata?: Record<string, unknown> }>([
    ['t-1', { id: 't-1', title: 'Plant site', resourceId: 'gitlab:7', updatedAt: '2026-12-01T10:00:00Z', metadata: { other: 'kept' } }],
    ['t-2', { id: 't-2', title: 'Old chat', resourceId: 'gitlab:7', updatedAt: '2026-11-30T10:00:00Z' }],
    ['t-3', { id: 't-3', title: "Bob's chat", resourceId: 'gitlab:8' }],
  ]);
  const messages = new Map([['t-1', [{ id: 'm-1', role: 'user', content: 'hi' }]]]);
  const memory: ConversationMemory = {
    async getThreadById({ threadId }) {
      return threads.get(threadId) ?? null;
    },
    async listThreads(args) {
      const owner = (args.filter as { resourceId: string }).resourceId;
      return { threads: [...threads.values()].filter(thread => thread.resourceId === owner) };
    },
    async recall({ threadId }) {
      return { messages: messages.get(threadId) ?? [] };
    },
    async updateThread({ id, title, metadata }) {
      threads.set(id, { ...threads.get(id)!, title, metadata });
      return {};
    },
  };
  return { memory, threads, messages };
}

describe('conversations (soft delete)', () => {
  it('lists only your own visible conversations', async () => {
    const { memory } = fakeMemory();
    expect((await listConversations(memory, 'gitlab:7')).map(thread => thread.id)).toEqual(['t-1', 't-2']);
  });

  it('hides a deleted conversation from its owner but keeps everything on the server', async () => {
    const { memory, threads, messages } = fakeMemory();
    const thread = (await visibleConversation(memory, 'gitlab:7', 't-1'))!;
    await hideConversation(memory, thread, 'gitlab:7', new Date('2026-12-02T09:00:00Z'));

    expect((await listConversations(memory, 'gitlab:7')).map(t => t.id)).toEqual(['t-2']);
    expect(await visibleConversation(memory, 'gitlab:7', 't-1')).toBeNull();
    // Still stored: the thread with its title and other metadata, and its messages.
    expect(threads.get('t-1')).toMatchObject({
      title: 'Plant site',
      metadata: { other: 'kept', hiddenAt: '2026-12-02T09:00:00.000Z', hiddenBy: 'gitlab:7' },
    });
    expect(isHidden(threads.get('t-1'))).toBe(true);
    expect(messages.get('t-1')).toHaveLength(1);
  });

  it("can't open or delete someone else's conversation", async () => {
    const { memory } = fakeMemory();
    expect(await visibleConversation(memory, 'gitlab:7', 't-3')).toBeNull();
    expect(await visibleConversation(memory, 'gitlab:7', '../t-3')).toBeNull();
  });
});
