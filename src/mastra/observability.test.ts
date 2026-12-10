import { describe, expect, it } from 'vitest';
import { OmitFileData, omitFileData } from './observability';

const jpeg = `/9j/4AAQSkZJRgABAQ${'A'.repeat(130_000)}`;

describe('omitting file data from traces', () => {
  it('replaces image data in messages and leaves text, code and the live messages alone', () => {
    const code = `---\nimport Base from '../layouts/BaseLayout.astro';\n---\n${'<p class="text-lg">Hello</p>\n'.repeat(200)}`;
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Render: E&N_2027 (desktop): section-hero' },
          { type: 'file', data: jpeg, mimeType: 'image/jpeg' },
          { type: 'file', data: `${jpeg.slice(0, 131_072)}…[truncated]`, mimeType: 'image/jpeg' },
          { type: 'image', image: new Uint8Array(5000) },
        ],
      },
      { role: 'tool', content: [{ type: 'text', text: code }, { type: 'text', text: `data:image/png;base64,${'iVBOR'.repeat(400)}` }] },
    ];
    const result = omitFileData({ messages }) as { messages: typeof messages };
    const [user, tool] = result.messages;
    expect(user.content[0]).toEqual({ type: 'text', text: 'Render: E&N_2027 (desktop): section-hero' });
    expect(user.content[1]).toEqual({ type: 'file', data: '[file data omitted from trace, 130018 characters]', mimeType: 'image/jpeg' });
    expect((user.content[2] as { data: string }).data).toMatch(/^\[file data omitted/);
    expect((user.content[3] as { image: unknown }).image).toBe('[file data omitted from trace, 5000 bytes]');
    expect((tool.content[0] as { text: string }).text).toBe(code);
    expect((tool.content[1] as { text: string }).text).toMatch(/^\[file data omitted/);
    // The agent's own messages are untouched.
    expect((messages[0].content[1] as { data: string }).data).toBe(jpeg);
  });

  it('returns the same objects when there is nothing to omit, and the same span', () => {
    const input = { messages: [{ role: 'user', content: 'hi' }] };
    expect(omitFileData(input)).toBe(input);
    const span = { input: { image: jpeg }, output: 'done', attributes: { model: 'claude' } } as never;
    expect(new OmitFileData().process(span)).toBe(span);
    expect((span as { input: { image: string } }).input.image).toMatch(/^\[file data omitted/);
  });
});
