import type { ProcessLLMRequestArgs, ProcessLLMRequestResult, Processor } from '@mastra/core/processors';

/**
 * Leaves Claude's reasoning from earlier turns out of what's sent to the model.
 *
 * Claude signs its reasoning (thinking blocks) for the exact instructions and
 * tools it ran with. Memory stores them with each reply and sends them back on
 * every later turn, so after the Site Manager changes (new instructions, a new
 * tool), every conversation from before failed on each message: "Invalid
 * `signature` in `thinking` block … bound to a different conversation".
 *
 * Only the turn in progress needs its reasoning (Claude continues it across tool
 * calls); earlier turns' reasoning adds little, so it's dropped from the request.
 * The stored conversation is unchanged: processLLMRequest only rewrites the
 * outbound request.
 */
export class DropOldThinking implements Processor {
  readonly id = 'drop-old-thinking';

  processLLMRequest({ prompt }: ProcessLLMRequestArgs): ProcessLLMRequestResult {
    const next = withoutOldThinking(prompt);
    return next === prompt ? undefined : { prompt: next };
  }
}

type Prompt = ProcessLLMRequestArgs['prompt'];

/** The prompt without reasoning before the latest user message; the same prompt when there's none to drop. */
export function withoutOldThinking(prompt: Prompt): Prompt {
  // The turn in progress starts at the latest user message (tool results have the role "tool").
  const turnStart = prompt.map(message => message.role).lastIndexOf('user');
  if (turnStart <= 0) return prompt;
  let changed = false;
  const next: Prompt = [];
  prompt.forEach((message, index) => {
    if (index >= turnStart || message.role !== 'assistant' || !message.content.some(part => part.type === 'reasoning')) {
      next.push(message);
      return;
    }
    changed = true;
    const content = message.content.filter(part => part.type !== 'reasoning');
    // A reply that was only reasoning has nothing left to send.
    if (content.length) next.push({ ...message, content });
  });
  return changed ? next : prompt;
}
