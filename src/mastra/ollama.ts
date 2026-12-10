import type { OpenAICompatibleConfig } from '@mastra/core/llm';

// Ollama serves an OpenAI-compatible API at /v1. Mastra's model router accepts
// `{ id, url }` and talks to it like any OpenAI-compatible provider.
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';

// Models requested via `ollama()`, so startup only checks what agents use.
const usedModels = new Set<string>();

/**
 * Model config for a local Ollama model. Use it anywhere Mastra takes a model:
 *
 *   new Agent({ model: ollama('qwen3:8b'), ... })
 *
 * Pick a model that supports tool calling if the agent uses tools. Provider-native
 * tools such as `webSearchTool` don't work with Ollama models.
 */
export function ollama(model: string): OpenAICompatibleConfig {
  usedModels.add(model);
  return ollamaConfig(model);
}

/** The model config without registering it for the startup check (for models chosen per request). */
export function ollamaConfig(model: string): OpenAICompatibleConfig {
  return {
    id: `ollama/${model}`,
    url: OLLAMA_BASE_URL,
    // Ollama ignores the key, but the OpenAI-compatible client expects one.
    apiKey: 'ollama',
  };
}

/** Models Ollama has pulled right now, or null if Ollama isn't reachable. */
export async function pulledOllamaModels(fetchImpl: typeof fetch = fetch): Promise<string[] | null> {
  try {
    const res = await fetchImpl(`${OLLAMA_BASE_URL.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { id: string }[] };
    return (body.data ?? []).map(m => m.id);
  } catch {
    return null;
  }
}

/**
 * Fails fast at startup if any agent uses an Ollama model and Ollama isn't
 * reachable or the model hasn't been pulled. No-op when no agent uses Ollama.
 * Call it after the agents are imported.
 */
export async function assertOllamaReady(): Promise<void> {
  if (usedModels.size === 0) return;

  const modelsUrl = `${OLLAMA_BASE_URL.replace(/\/+$/, '')}/models`;

  let available: string[];
  try {
    const res = await fetch(modelsUrl, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const body = (await res.json()) as { data?: { id: string }[] };
    available = (body.data ?? []).map(m => m.id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Ollama is not reachable at ${OLLAMA_BASE_URL} (${reason}). ` +
        'Start it with `ollama serve` (or open the Ollama app), or set OLLAMA_BASE_URL.',
    );
  }

  const missing = [...usedModels].filter(
    model => !available.includes(model) && !available.includes(`${model}:latest`),
  );
  if (missing.length > 0) {
    throw new Error(
      `Ollama is running but these models are not pulled: ${missing.join(', ')}. ` +
        `Run ${missing.map(m => `\`ollama pull ${m}\``).join(' and ')}.`,
    );
  }
}
