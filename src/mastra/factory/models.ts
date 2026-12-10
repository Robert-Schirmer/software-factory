import type { MastraModelConfig } from '@mastra/core/llm';
import type { RequestContext } from '@mastra/core/request-context';
import { ollamaConfig, pulledOllamaModels } from '../ollama';
import { ANTHROPIC_KEYS, UserKeyError, resolveUserKey, signedInUser } from './user-keys';

/**
 * Models people can choose in the chat app. This file is the only place they're
 * defined: edit FACTORY_MODELS and LOCAL_MODELS below to change what's offered.
 *
 * - Claude models (called with the signed-in person's own key) apply to the chat
 *   and to the workflows it starts (planner, builder, security auditor).
 * - Local Ollama models apply to the chat only. Building, planning and reviews
 *   then use the default Claude model, because small local models write
 *   noticeably worse code and reviews. A local model is only offered while
 *   Ollama is running and has it pulled.
 *
 * Only models on these lists are ever used; anything else falls back to the default.
 */
export type ModelOption = {
  id: string;
  label: string;
  description: string;
  local?: boolean;
  /** Set when planning, building and reviews run on a different model than this one (shown in the chat while they run). */
  workModelLabel?: string;
  /** A short warning shown under this model's replies in the chat, while it writes and after. */
  disclaimer?: string;
};

export const FACTORY_MODELS: readonly ModelOption[] = [
  { id: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5', description: 'Balanced speed and quality (recommended)' },
  { id: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5', description: 'Most thorough; slower and costs more' },
  { id: 'anthropic/claude-fable-5-2', label: 'Claude Fable 5.2', description: 'Newest generation' },
  { id: 'anthropic/claude-haiku-5-5', label: 'Claude Haiku 5.5', description: 'Fastest and cheapest; good for quick questions or small targeted changes' },
];

/** The default when nobody chose. Must be one of FACTORY_MODELS (Claude). */
export const DEFAULT_MODEL_ID = 'anthropic/claude-sonnet-5-5';
const DEFAULT_MODEL_LABEL = FACTORY_MODELS.find(model => model.id === DEFAULT_MODEL_ID)?.label ?? DEFAULT_MODEL_ID;

/** Local models are Ollama models: their ID is "ollama/" plus the Ollama model name (as in `ollama pull <name>`). */
const LOCAL_PREFIX = 'ollama/';

/** Shown under a local model's replies unless its entry below sets its own `disclaimer` (or `null` for none). */
const DEFAULT_LOCAL_DISCLAIMER = 'Small local model: slow and only good for simple questions.';

/**
 * Local models offered for the chat. They must support tool calling, and are only shown while Ollama has them pulled.
 * `disclaimer`: the warning shown under the model's replies in the chat; leave it out for DEFAULT_LOCAL_DISCLAIMER, or `null` for none.
 */
const LOCAL_MODEL_LIST: readonly (Omit<ModelOption, 'local' | 'workModelLabel' | 'disclaimer'> & { disclaimer?: string | null })[] = [
  {
    id: 'ollama/qwen3:8b',
    label: 'Local: qwen3:8b',
    description: `Runs only the chat on local model (no API key, only costs electricity ⚡️). This model can be slow and make mistakes. Work triggered by chat (building, reviewing) will use ${DEFAULT_MODEL_LABEL}.`,
    disclaimer: 'qwen3:8b is a small, slow local model, only good for simple questions.',
  },
];

export const LOCAL_MODELS: readonly ModelOption[] = LOCAL_MODEL_LIST.map(({ disclaimer, ...model }) => ({
  ...model,
  ...(disclaimer === null ? {} : { disclaimer: disclaimer ?? DEFAULT_LOCAL_DISCLAIMER }),
  local: true,
  // Matches workModelId(): local chats hand building and reviews to the default Claude model.
  workModelLabel: DEFAULT_MODEL_LABEL,
}));

export const isLocalModel = (id: string) => id.startsWith(LOCAL_PREFIX);

/** Request context key carrying the chosen model ID. */
export const MODEL_CONTEXT_KEY = 'factory.model';

export function isFactoryModel(id: unknown): id is string {
  return typeof id === 'string' && [...FACTORY_MODELS, ...LOCAL_MODELS].some(model => model.id === id);
}

/** The model chosen for the chat. */
export function chosenModelId(requestContext: RequestContext | undefined): string {
  const chosen = requestContext?.get(MODEL_CONTEXT_KEY);
  return isFactoryModel(chosen) ? chosen : DEFAULT_MODEL_ID;
}

/** The model for workflow agents (planner, builder, auditor): the chosen one if it's Claude, else the default. */
export function workModelId(requestContext: RequestContext | undefined): string {
  const chosen = chosenModelId(requestContext);
  return isLocalModel(chosen) ? DEFAULT_MODEL_ID : chosen;
}

/** Whether the chosen chat model needs the person's Anthropic key. */
export function chatNeedsAnthropicKey(modelId: string | undefined): boolean {
  return !modelId || !isLocalModel(modelId);
}

let cachedAvailability: { at: number; pulled: string[] | null } | null = null;

/** Models to show in the picker: Claude models, plus local ones Ollama has pulled right now. */
export async function availableModels(): Promise<ModelOption[]> {
  const local = LOCAL_MODELS;
  if (local.length === 0) return [...FACTORY_MODELS];
  if (!cachedAvailability || Date.now() - cachedAvailability.at > 30_000) {
    cachedAvailability = { at: Date.now(), pulled: await pulledOllamaModels() };
  }
  const pulled = cachedAvailability.pulled ?? [];
  return [
    ...FACTORY_MODELS,
    ...local.filter(model => {
      const name = model.id.slice(LOCAL_PREFIX.length);
      return pulled.includes(name) || pulled.includes(`${name}:latest`);
    }),
  ];
}

/**
 * Stand-in key when the person has none. Mastra also resolves models just to
 * list agents or handle conversation requests, so throwing here would log an
 * error on nearly every request from someone without a key. An empty key isn't
 * an option: Mastra would then fall back to the shared ANTHROPIC_API_KEY. The
 * gateway and the workflows check for the key before a model is called.
 */
export const MISSING_KEY_PLACEHOLDER = 'missing-anthropic-key--add-it-in-factory-settings';

function claudeConfig(id: string, requestContext: RequestContext): MastraModelConfig {
  let apiKey: string;
  try {
    apiKey = resolveUserKey(ANTHROPIC_KEYS, requestContext);
  } catch (error) {
    if (!(error instanceof UserKeyError)) throw error;
    apiKey = MISSING_KEY_PLACEHOLDER;
  }
  return { id: id as `${string}/${string}`, apiKey };
}

/** Dynamic `model` for the Site Manager (the chat): Claude or a local model. */
export function factoryModel({ requestContext }: { requestContext: RequestContext }): MastraModelConfig {
  const id = chosenModelId(requestContext);
  return isLocalModel(id) ? ollamaConfig(id.slice(LOCAL_PREFIX.length)) : claudeConfig(id, requestContext);
}

/** Dynamic `model` for workflow agents (planner, builder, security auditor): always Claude. */
export function workModel({ requestContext }: { requestContext: RequestContext }): MastraModelConfig {
  return claudeConfig(workModelId(requestContext), requestContext);
}

/**
 * Stops a workflow early with a clear message when the person has no Anthropic
 * key (e.g. they chat with a local model), instead of failing later at the model call.
 */
export function requireAnthropicKey(requestContext: RequestContext | undefined): void {
  resolveUserKey(ANTHROPIC_KEYS, requestContext);
}

/**
 * Who a run is for, attached to its traces. Mastra's trace correlation fields
 * read `userId` from span metadata, so traces (and logs written during them) can
 * be filtered by user. Taken from the verified session, never from the request.
 */
export function traceIdentity(requestContext: RequestContext | undefined, role: 'chat' | 'work' = 'chat'): Record<string, string> {
  const user = signedInUser(requestContext);
  return {
    userId: user?.id ?? 'local',
    ...(user?.name ? { userName: user.name } : {}),
    model: role === 'chat' ? chosenModelId(requestContext) : workModelId(requestContext),
  };
}

/**
 * Prompt caching for Claude, for every agent's `defaultOptions.providerOptions`.
 * It sets Anthropic's top-level cache_control: each request is cached up to its
 * last block, so the next step of an agent run re-reads the earlier
 * conversation (instructions, design renders, files read so far) at the cached
 * rate, about a tenth of the input price. Local models ignore it.
 */
export const PROMPT_CACHING = { anthropic: { cacheControl: { type: 'ephemeral' } } } as const;

/** USD per million tokens. Cache writes cost 1.25 times the input price. Keep in step with FACTORY_MODELS. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  'anthropic/claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'anthropic/claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'anthropic/claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'anthropic/claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
/** For a model missing above: the most expensive, so a spending cap errs on the safe side. */
const FALLBACK_PRICE = PRICES['anthropic/claude-fable-5-2'];

export type StepUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
};

/**
 * Estimated cost in USD of one model step. `inputTokens` may or may not include
 * the cached tokens (it depends on the provider package), so it's read as the
 * total when it's at least the cached part, and as the uncached part otherwise.
 */
export function estimateStepCost(modelId: string, usage: StepUsage | undefined): number {
  if (!usage) return 0;
  const price = PRICES[modelId] ?? FALLBACK_PRICE;
  const read = usage.cachedInputTokens ?? 0;
  const written = usage.cacheCreationInputTokens ?? 0;
  const input = usage.inputTokens ?? 0;
  const uncached = input >= read + written ? input - read - written : input;
  const tokens = uncached * price.input + written * price.input * 1.25 + read * price.cacheRead + (usage.outputTokens ?? 0) * price.output;
  return tokens / 1_000_000;
}
