import { describe, expect, it } from 'vitest';
import { DropOldThinking, withoutOldThinking } from './old-thinking';

type Prompt = Parameters<typeof withoutOldThinking>[0];

const signed = (text: string) => ({ type: 'reasoning' as const, text, providerOptions: { anthropic: { signature: `sig-${text}` } } });
const text = (value: string) => ({ type: 'text' as const, text: value });

describe('earlier reasoning', () => {
  const prompt: Prompt = [
    { role: 'system', content: 'You are the Site Manager.' },
    { role: 'user', content: [text('hi')] },
    { role: 'assistant', content: [signed('one'), text('Hello!')] },
    { role: 'user', content: [text('status?')] },
    // A reply that was only (redacted) reasoning.
    { role: 'assistant', content: [{ type: 'reasoning', text: '', providerOptions: { anthropic: { redactedData: 'xyz' } } }] },
    { role: 'user', content: [text('do it')] },
    { role: 'assistant', content: [signed('now'), { type: 'tool-call', toolCallId: 'k1', toolName: 'look', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'k1', toolName: 'look', output: { type: 'json', value: { ok: true } } }] },
  ];

  it("is left out of the request, but the turn in progress keeps its own", () => {
    expect(withoutOldThinking(prompt)).toEqual([
      prompt[0],
      prompt[1],
      { role: 'assistant', content: [text('Hello!')] },
      prompt[3],
      prompt[5],
      prompt[6],
      prompt[7],
    ]);
  });

  it('leaves prompts without earlier reasoning untouched', () => {
    const first: Prompt = [{ role: 'system', content: 'x' }, { role: 'user', content: [text('hi')] }];
    expect(withoutOldThinking(first)).toBe(first);
    const plain: Prompt = [prompt[1], { role: 'assistant', content: [text('Hello!')] }, prompt[3]];
    expect(withoutOldThinking(plain)).toBe(plain);
    expect(new DropOldThinking().processLLMRequest({ prompt: plain } as never)).toBeUndefined();
  });
});
