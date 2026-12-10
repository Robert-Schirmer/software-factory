import type { RequestContext } from '@mastra/core/request-context';
import { FIGMA_KEYS, resolveUserKey } from '../factory/user-keys';
import { type FetchLike, getJson } from './http';

const FIGMA_API = 'https://api.figma.com';

export type FigmaConfig = { token: string };

export type FigmaNode = {
  id: string;
  name: string;
  type: string;
  children?: FigmaNode[];
  characters?: string;
  componentId?: string;
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  [key: string]: unknown;
};

export type FigmaFile = {
  name: string;
  lastModified: string;
  version: string;
  document: FigmaNode;
  components: Record<string, { key: string; name: string; description: string }>;
  styles: Record<string, { key: string; name: string; styleType: string; description: string }>;
};

export type FigmaVersion = {
  id: string;
  created_at: string;
  label: string | null;
  description: string | null;
  user: { handle: string };
};

export type FigmaLink = { fileKey: string; nodeId: string | null };

/**
 * Parses Figma file URLs, including design, file, proto and branch URLs.
 * `node-id=1-2` (URL form) becomes `1:2` (API form).
 * Returns null for anything that isn't a Figma file URL.
 */
export function parseFigmaUrl(input: string): FigmaLink | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !/^(www\.)?figma\.com$/.test(url.hostname)) return null;

  const match = url.pathname.match(/^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/);
  if (!match) return null;

  const rawNodeId = url.searchParams.get('node-id');
  const nodeId = rawNodeId ? rawNodeId.replace(/-/g, ':') : null;
  return { fileKey: match[2] ?? match[1], nodeId: nodeId && /^\d+:\d+$/.test(nodeId) ? nodeId : null };
}

/**
 * Thin read-only Figma REST client. Only called when a chat triggers a Figma
 * action; there's no polling.
 */
export function createFigmaClient(config: FigmaConfig, fetchImpl: FetchLike = fetch) {
  const get = <T>(path: string) => getJson<T>(fetchImpl, 'Figma', FIGMA_API, path, { 'X-Figma-Token': config.token });
  const file = (fileKey: string) => `/v1/files/${encodeURIComponent(fileKey)}`;

  return {
    /** Document tree, components and styles. `depth` limits how deep the tree goes (2 = pages and top-level frames). */
    getFile(fileKey: string, options: { depth?: number; version?: string } = {}): Promise<FigmaFile> {
      const params = new URLSearchParams();
      if (options.depth) params.set('depth', String(options.depth));
      if (options.version) params.set('version', options.version);
      const query = params.size ? `?${params}` : '';
      return get<FigmaFile>(`${file(fileKey)}${query}`);
    },

    /** Full subtrees for specific nodes (e.g. top-level frames), keyed by node ID. */
    async getNodes(fileKey: string, nodeIds: string[], options: { depth?: number } = {}): Promise<Record<string, FigmaNode>> {
      const params = new URLSearchParams({ ids: nodeIds.join(',') });
      if (options.depth) params.set('depth', String(options.depth));
      const result = await get<{ nodes: Record<string, { document: FigmaNode } | null> }>(`${file(fileKey)}/nodes?${params}`);
      return Object.fromEntries(
        Object.entries(result.nodes).flatMap(([id, node]) => (node ? [[id, node.document] as const] : [])),
      );
    },

    /** Download URLs for the original images used as image fills, keyed by imageRef. */
    async getImageFills(fileKey: string): Promise<Record<string, string>> {
      const result = await get<{ meta?: { images?: Record<string, string> } }>(`${file(fileKey)}/images`);
      return result.meta?.images ?? {};
    },

    /** Version history, newest first. The first entry is compared with `.factory/figma-version.json`. */
    async getVersions(fileKey: string): Promise<FigmaVersion[]> {
      const result = await get<{ versions: FigmaVersion[] }>(`${file(fileKey)}/versions`);
      return result.versions;
    },

    /** Renders nodes (frames, icons) and returns temporary image URLs by node ID. */
    async renderImages(
      fileKey: string,
      nodeIds: string[],
      options: { format?: 'png' | 'svg' | 'jpg'; scale?: number } = {},
    ): Promise<Record<string, string | null>> {
      const params = new URLSearchParams({ ids: nodeIds.join(','), format: options.format ?? 'png' });
      if (options.scale) params.set('scale', String(options.scale));
      const result = await get<{ err: string | null; images: Record<string, string | null> }>(
        `/v1/images/${encodeURIComponent(fileKey)}?${params}`,
      );
      if (result.err) throw new Error(`Figma could not render images: ${result.err}`);
      return result.images;
    },
  };
}

export type FigmaClient = ReturnType<typeof createFigmaClient>;

/**
 * Figma client using the signed-in person's own Figma token (FIGMA_KEYS), or
 * FIGMA_TOKEN in single-user mode. Throws a clear error if they have none.
 */
export function figmaClientFor(requestContext: RequestContext | undefined, fetchImpl: FetchLike = fetch): FigmaClient {
  return createFigmaClient({ token: resolveUserKey(FIGMA_KEYS, requestContext) }, fetchImpl);
}
