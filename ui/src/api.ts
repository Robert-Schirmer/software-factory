import { MastraClient } from '@mastra/client-js';

/**
 * Talks to the factory gateway (same origin). The session is an HttpOnly
 * cookie the browser sends automatically; the custom header marks requests as
 * coming from this app (the gateway refuses writes without it).
 */
export const AGENT_ID = 'site-manager';

export const client = new MastraClient({
  baseUrl: window.location.origin,
  credentials: 'same-origin',
  headers: { 'x-factory-request': '1' },
});

export type Me = { name: string; username: string; hasAnthropicKey: boolean; hasFigmaToken: boolean; singleUser?: boolean };

export async function getMe(): Promise<Me | null> {
  const response = await fetch('/factory/me', { credentials: 'same-origin' });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Couldn't load your account (HTTP ${response.status})`);
  return response.json();
}

/** With sign-in, the server replaces this with the signed-in person's ID. */
export const resourceId = (me: Me) => (me.singleUser ? 'local' : me.username);

export type Thread = { id: string; title?: string; updatedAt?: string; createdAt?: string };

/** Calls the factory's conversation routes (through the gateway). */
async function conversationsApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/conversations${path}`, {
    ...init,
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(init.method && init.method !== 'GET' ? { 'x-factory-request': '1' } : {}) },
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw Object.assign(new Error(body.error ?? `HTTP ${response.status}`), { status: response.status });
  return body as T;
}

/** Your visible conversations, newest first (hidden ones are left out by the server). */
export async function listThreads(_me: Me): Promise<Thread[]> {
  const { threads } = await conversationsApi<{ threads: Thread[] }>('');
  return threads.sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
}

/** `model`: the ID of the model that wrote a reply (as in the model list), when known. */
export type ChatMessage = { id: string; role: 'user' | 'assistant'; text: string; model?: string };

/** The model that wrote a stored reply, from the metadata Mastra saves with it (e.g. "ollama" + "qwen3:8b"). */
function messageModel(content: unknown): string | undefined {
  const metadata = (content as { metadata?: { provider?: unknown; modelId?: unknown } } | null)?.metadata;
  if (typeof metadata?.provider !== 'string' || typeof metadata.modelId !== 'string') return undefined;
  return `${metadata.provider.split('.')[0]}/${metadata.modelId}`;
}

/** Text of a stored message, whatever shape Mastra stored it in. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  const value = content as { parts?: { type: string; text?: string }[]; content?: unknown };
  if (Array.isArray(value.parts)) return joinTextParts(value.parts);
  if (Array.isArray(value.content)) return messageText({ parts: value.content });
  return typeof value.content === 'string' ? value.content : '';
}

/**
 * A reply's text parts, with a blank line where tool calls came between them
 * (as while streaming), so "…sites." and "I found…" don't run together.
 */
function joinTextParts(parts: { type: string; text?: string }[]): string {
  let text = '';
  let toolsSince = false;
  for (const part of parts) {
    if (part.type === 'text' && part.text) {
      if (text && toolsSince) text = `${text.trimEnd()}\n\n${part.text.trimStart()}`;
      else text += part.text;
      toolsSince = false;
    } else if (part.type !== 'reasoning') {
      toolsSince = true;
    }
  }
  return text;
}

export async function loadMessages(threadId: string): Promise<ChatMessage[]> {
  const result = await conversationsApi<{ messages?: unknown[] }>(`/${encodeURIComponent(threadId)}/messages`);
  return (result.messages ?? [])
    .map(raw => raw as { id: string; role: string; content: unknown })
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => ({
      id: message.id,
      role: message.role as 'user' | 'assistant',
      text: messageText(message.content),
      ...(message.role === 'assistant' ? { model: messageModel(message.content) } : {}),
    }))
    .filter(message => message.text.trim());
}

/** Hides the conversation from you. It stays on the server (messages, traces and feedback) for admins. */
export async function deleteThread(threadId: string): Promise<void> {
  await conversationsApi(`/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
}

/** Readable names for what the Site Manager is doing. */
const ACTIVITY: Record<string, string> = {
  list_sites: 'Looking up sites',
  check_site_project: 'Checking the GitLab project',
  get_site_status: 'Checking the site status',
  read_merge_request_comments: 'Reading the merge request comments',
  plan_site_change: 'Planning the change',
  inspect_figma_design: 'Reading the Figma design',
  view_reference_site: 'Looking at the example website. This takes up to a minute',
  'workflow-createSite': 'Building the site and opening a merge request. This takes a few minutes',
  'workflow-updateSite': 'Making the change and updating the merge request. This takes a few minutes',
  'workflow-iterateSite': 'Applying your feedback and pushing to the merge request',
  'workflow-reviewMergeRequest': 'Reviewing the merge request and running its CI. This takes a few minutes',
};

export function describeActivity(toolName: string): string {
  return ACTIVITY[toolName] ?? 'Working';
}

/** Tools that hand the work to the planner, builder or auditor (which may run on another model than the chat). */
export function runsWorkAgents(toolName: string): boolean {
  return toolName === 'plan_site_change' || toolName === 'view_reference_site' || toolName.startsWith('workflow-');
}

export type WorkflowStep = { id: string; label: string };

/** The steps of each workflow the Site Manager runs, in order (IDs match src/mastra/workflows). */
const WORKFLOW_STEPS: Record<string, WorkflowStep[]> = {
  'workflow-createSite': [
    { id: 'prepare', label: 'Set up the project from the site template' },
    { id: 'design', label: 'Read the Figma design (if one was given)' },
    { id: 'plan', label: 'Plan the pages, content and design' },
    { id: 'build', label: 'Write the pages' },
    { id: 'verify', label: 'Check: type check, build and infrastructure' },
    { id: 'look', label: 'Look at the pages and fix what looks broken' },
    { id: 'publish', label: 'Open the merge request' },
  ],
  'workflow-updateSite': [
    { id: 'prepare', label: 'Get the latest site code' },
    { id: 'apply', label: 'Make the change' },
    { id: 'verify', label: 'Check: type check, build and infrastructure' },
    { id: 'look', label: 'Look at the changed pages (large visual changes only)' },
    { id: 'publish', label: 'Push and open the merge request' },
  ],
  'workflow-iterateSite': [
    { id: 'prepare', label: "Get the merge request's code" },
    { id: 'apply', label: 'Apply your feedback' },
    { id: 'verify', label: 'Check: type check and build' },
    { id: 'look', label: 'Look at the changed pages (only if asked)' },
    { id: 'push', label: 'Push to the merge request' },
  ],
  'workflow-reviewMergeRequest': [
    { id: 'prepare', label: 'Read what the merge request changes' },
    { id: 'start-checks', label: 'Start CI on the latest commit' },
    { id: 'review', label: 'Review the changes and rate the overall risk (security check if high)' },
    { id: 'wait-checks', label: 'Wait for CI (build and checks)' },
    { id: 'report', label: 'Post the review on the merge request' },
  ],
};

export function workflowSteps(toolName: string): WorkflowStep[] | null {
  return WORKFLOW_STEPS[toolName] ?? null;
}

/**
 * Random ID for conversations and messages. crypto.randomUUID() only exists on
 * HTTPS pages and localhost; the factory is usually reached over plain HTTP on
 * the local network, so build it from crypto.getRandomValues(), which works everywhere.
 */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Thumbs up/down (+1/-1) and an optional comment on a reply. */
export async function sendFeedback(input: { threadId: string; messageId: string; rating: 1 | -1; comment?: string }): Promise<void> {
  const response = await fetch('/api/feedback', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-factory-request': '1' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Couldn't send feedback (HTTP ${response.status})`);
  }
}

export type ModelOption = {
  id: string;
  label: string;
  description: string;
  /** Set when planning, building and reviews run on another model than this one. */
  workModelLabel?: string;
  /** A short warning shown under this model's replies (set for local models; see src/mastra/factory/models.ts). */
  disclaimer?: string;
};

export async function getModels(): Promise<{ models: ModelOption[]; default: string }> {
  const response = await fetch('/factory/models', { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Couldn't load models (HTTP ${response.status})`);
  return response.json();
}

/** Request context key the factory reads the chosen model from (see src/mastra/factory/models.ts). */
export const MODEL_CONTEXT_KEY = 'factory.model';
const MODEL_STORAGE_KEY = 'software-factory:model';

export const savedModel = () => window.localStorage.getItem(MODEL_STORAGE_KEY);
export const saveModel = (id: string) => window.localStorage.setItem(MODEL_STORAGE_KEY, id);

/** The plain message from a server error, e.g. `HTTP error! status: 409 - {"error":"..."}` -> "...". */
export function friendlyError(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : typeof error === 'string'
          ? error
          : JSON.stringify(error) ?? '';
  const match = message.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`);
    } catch {
      return match[1];
    }
  }
  return message || 'Something went wrong.';
}

/**
 * The reply still running in a conversation, remembered in this browser so a
 * refreshed page can reconnect to it (see observeRun). Mastra keeps a run going
 * when the page goes away, and replays its events to a reconnecting page for as
 * long as the run lasts (and about 30 seconds after).
 */
export type ActiveRun = { runId: string; text: string; startedAt: number };

const ACTIVE_RUN_PREFIX = 'software-factory:active-run:';
/** Older than this, a remembered run is gone (or finished long ago): forget it. */
const ACTIVE_RUN_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function saveActiveRun(threadId: string, run: ActiveRun): void {
  try {
    window.localStorage.setItem(ACTIVE_RUN_PREFIX + threadId, JSON.stringify(run));
  } catch {
    // Storage unavailable (private window): a refresh just won't reconnect.
  }
}

export function getActiveRun(threadId: string): ActiveRun | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_RUN_PREFIX + threadId);
    if (!raw) return null;
    const run = JSON.parse(raw) as Partial<ActiveRun>;
    if (typeof run.runId !== 'string' || typeof run.text !== 'string' || typeof run.startedAt !== 'number' || Date.now() - run.startedAt > ACTIVE_RUN_MAX_AGE_MS) {
      clearActiveRun(threadId);
      return null;
    }
    return run as ActiveRun;
  } catch {
    return null;
  }
}

export function clearActiveRun(threadId: string): void {
  try {
    window.localStorage.removeItem(ACTIVE_RUN_PREFIX + threadId);
  } catch {
    // Nothing to clear.
  }
}

/**
 * Reconnects to a running reply: replays its events so far, then live ones.
 * Rejects with `status` 404 when the run has finished and been cleared, or
 * stopped with the factory. Its own client, so `signal` can end it.
 */
export function observeRun(runId: string, signal: AbortSignal) {
  const observer = new MastraClient({
    baseUrl: window.location.origin,
    credentials: 'same-origin',
    headers: { 'x-factory-request': '1' },
    abortSignal: signal,
  });
  return observer.getAgent(AGENT_ID).observe({ runId });
}

/** Asks the factory to stop a running reply (and any build it started). Best effort. */
export async function stopRun(runId: string): Promise<void> {
  await fetch(`/api/agents/${AGENT_ID}/runs/${encodeURIComponent(runId)}/abort`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-factory-request': '1' },
  }).catch(() => undefined);
}
