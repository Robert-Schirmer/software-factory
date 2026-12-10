import type { AnySpan, SpanOutputProcessor } from '@mastra/core/observability';

/**
 * Leaves image and file data out of traces. Agents that look at design renders
 * and screenshots carry them in every step, and Mastra records the whole
 * conversation on several spans per step, so one site build stored over 1 GB of
 * base64 and its trace could no longer be shown in Studio ("Invalid string
 * length"). Long base64 strings (and data: URLs) are replaced with a short
 * placeholder; everything else is kept.
 *
 * Builds copies instead of editing in place: a span's input can be the agent's
 * live message objects.
 */

/** Strings at least this long that are entirely base64 are treated as file data. */
const MIN_DATA_LENGTH = 1_000;
const BASE64 = /^[A-Za-z0-9+/\r\n]+={0,2}(…\[truncated\])?$/;
const DATA_URL = /^data:[\w.+-]+\/[\w.+-]+;base64,/;

function isFileData(value: string): boolean {
  if (value.length < MIN_DATA_LENGTH) return false;
  return DATA_URL.test(value) || (BASE64.test(value.slice(0, 4_000)) && BASE64.test(value.slice(-4_000)));
}

/** A copy of `value` with file data replaced; the same value when nothing changed. */
export function omitFileData(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return isFileData(value) ? `[file data omitted from trace, ${value.length} characters]` : value;
  if (value instanceof Uint8Array) return `[file data omitted from trace, ${value.byteLength} bytes]`;
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    let changed = false;
    const copy = value.map(item => {
      const next = omitFileData(item, seen);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? copy : value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
  let changed = false;
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const next = omitFileData(item, seen);
    if (next !== item) changed = true;
    copy[key] = next;
  }
  return changed ? copy : value;
}

export class OmitFileData implements SpanOutputProcessor {
  readonly name = 'omit-file-data';

  process(span?: AnySpan): AnySpan | undefined {
    if (!span) return span;
    span.input = omitFileData(span.input) as typeof span.input;
    span.output = omitFileData(span.output) as typeof span.output;
    span.attributes = omitFileData(span.attributes) as typeof span.attributes;
    return span;
  }

  async shutdown(): Promise<void> {}
}
