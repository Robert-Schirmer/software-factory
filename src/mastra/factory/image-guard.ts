import type { Processor } from '@mastra/core/processors';

/**
 * Keeps images an agent opens with the workspace read_file tool within Claude's
 * image limits. Once a conversation holds more than 20 images, every image in
 * it must be at most 2000px a side, and a single too-large photo fails the
 * whole request (and every request after it). Images over the limits are
 * replaced with a short note, so the agent knows the file is there and what
 * size it is, but never sees the pixels.
 */
export const MAX_VIEWED_SIDE = 2000;
export const MAX_VIEWED_BYTES = 3_500_000;

type MediaResult = { __workspaceMedia: true; text: string; mediaType: string; data: string };

function isMediaResult(value: unknown): value is MediaResult {
  const media = value as Partial<MediaResult> | null;
  return typeof media === 'object' && media !== null && media.__workspaceMedia === true && typeof media.data === 'string' && typeof media.mediaType === 'string';
}

/** Width and height from a PNG, JPEG or WebP header; null if it can't tell. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PNG: signature, then the IHDR chunk with width and height.
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) return { width: view.getUint32(16), height: view.getUint32(20) };
  // JPEG: walk the segments to the frame header (SOF0–SOF15, not DHT/JPG/DAC).
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      const length = view.getUint16(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
      }
      offset += 2 + length;
    }
    return null;
  }
  // WebP: RIFF container with a VP8, VP8L or VP8X chunk.
  if (bytes.length >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8 ') return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width, height };
    }
  }
  return null;
}

/** Why an image can't be shown to the model, or null if it can. */
export function oversizeReason(bytes: Uint8Array, mediaType: string): string | null {
  if (!mediaType.startsWith('image/')) return null;
  const size = imageDimensions(bytes);
  if (!size) return "its size couldn't be read";
  if (Math.max(size.width, size.height) > MAX_VIEWED_SIDE) return `it's ${size.width}×${size.height}px (at most ${MAX_VIEWED_SIDE}px a side can be viewed)`;
  if (bytes.length > MAX_VIEWED_BYTES) return `it's ${(bytes.length / 1_000_000).toFixed(1)} MB (at most ${MAX_VIEWED_BYTES / 1_000_000} MB can be viewed)`;
  return null;
}

export class ImageSizeGuard implements Processor {
  readonly id = 'image-size-guard';
  readonly name = 'Image size guard';

  async processToolResult({ toolName, toolCallId, args, result, messageList }: Parameters<NonNullable<Processor['processToolResult']>>[0]) {
    if (!isMediaResult(result)) return;
    const reason = oversizeReason(Buffer.from(result.data, 'base64'), result.mediaType);
    if (!reason) return;
    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId,
        toolName,
        args,
        result: `${result.text}: not shown, because ${reason}. The file is fine to use on the site as it is; the design renders and outline show how it's used.`,
      },
    });
  }
}
