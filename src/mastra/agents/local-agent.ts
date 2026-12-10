import { Agent } from '@mastra/core/agent';
import { createTool, webFetchTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import { ollama } from '../ollama';

// Simple deterministic tool for checking that the local model can call tools.
const currentTimeTool = createTool({
  id: 'current_time',
  description: 'Get the current date and time, optionally in a specific IANA time zone.',
  inputSchema: z.object({
    timeZone: z
      .string()
      .optional()
      .describe('IANA time zone, e.g. "America/Chicago". Defaults to the server time zone.'),
  }),
  execute: async ({ timeZone }) => {
    const now = new Date();
    return {
      iso: now.toISOString(),
      local: now.toLocaleString('en-US', { timeZone, dateStyle: 'full', timeStyle: 'long' }),
      timeZone: timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  },
});

export const localAgent = new Agent({
  id: 'local-agent',
  name: 'Local Agent (Ollama)',
  description: 'Test agent that runs entirely on a local Ollama model.',
  metadata: {
    suggestedPrompts: [
      'What time is it in Tokyo right now?',
      'Fetch https://example.com and summarize it in one sentence.',
      'Explain what you are and which tools you can use.',
    ],
  },
  instructions: `You are a helpful assistant running on a local model through Ollama.
Be concise. Use the current_time tool for any question about the current date or time, and the web_fetch tool to read a URL the user gives you. Do not guess facts those tools can provide.`,
  model: ollama('qwen3:8b'),
  // Recent-message history only. Observational memory is left off because its
  // automatic model selection can fall back to a hosted provider.
  memory: new Memory({
    options: {
      lastMessages: 20,
    },
  }),
  tools: {
    current_time: currentTimeTool,
    web_fetch: webFetchTool,
  },
});
