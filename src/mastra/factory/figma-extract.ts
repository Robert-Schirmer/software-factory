import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FetchLike } from '../integrations/http';
import type { FigmaClient, FigmaLink, FigmaNode } from '../integrations/figma';
import {
  type Breakpoint,
  type DesignFrame,
  type DesignNode,
  type DesignSpec,
  DesignSpecSchema,
  parseFrameName,
} from '../schemas';

/**
 * Turns a Figma file (or one page or frame of it) into what the factory works
 * from:
 * - a DesignSpec keyed by node ID (stored in .factory/design-spec.json for diffs)
 * - a readable outline per frame for the planner and builder
 * - PNG renders of each frame and section (temp files, for the agents to look at)
 * - photos used as image fills, downloaded into the site's src/assets/images/
 *   (Astro's <Image> optimizes them at build time)
 *
 * Pure code, no LLM. Only called when a chat asks for Figma.
 */

export type ExtractedSection = { id: string; name: string; width: number; height: number; render: string | null };

export type ExtractedFrame = {
  id: string;
  name: string;
  page: string;
  breakpoint: Breakpoint;
  /** True when page/breakpoint were inferred because the frame isn't named "<Page> / <Breakpoint>". */
  inferred: boolean;
  width: number;
  height: number;
  render: string | null;
  sections: ExtractedSection[];
  outline: string;
};

export type ExtractedAsset = { nodeId: string; name: string; path: string };

export type ExtractedDesign = {
  spec: DesignSpec;
  frames: ExtractedFrame[];
  assets: ExtractedAsset[];
  warnings: string[];
};

const MAX_FRAMES = 12;
const MAX_OUTLINE_LINES = 500;
const FRAME_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);

export function breakpointForWidth(width: number): Breakpoint {
  if (width >= 1024) return 'desktop';
  if (width >= 600) return 'tablet';
  return 'mobile';
}

const hex = (color: { r: number; g: number; b: number }) =>
  `#${[color.r, color.g, color.b].map(value => Math.round(value * 255).toString(16).padStart(2, '0')).join('')}`;

type Paint = { type: string; visible?: boolean; color?: { r: number; g: number; b: number; a?: number }; opacity?: number; imageRef?: string };

const visiblePaints = (paints: unknown): Paint[] => (Array.isArray(paints) ? (paints as Paint[]).filter(paint => paint.visible !== false) : []);
const solidFill = (node: FigmaNode) => visiblePaints(node.fills).find(paint => paint.type === 'SOLID' && paint.color);
const imageFill = (node: FigmaNode) => visiblePaints(node.fills).find(paint => paint.type === 'IMAGE' && paint.imageRef);

/** Which design to read: a file, and optionally pages, sections or frames in it (from one or more links). */
export type FigmaTarget = { fileKey: string; nodeIds: string[] };

/** Combines links into one target. All links must point into the same Figma file. */
export function figmaTarget(links: FigmaLink[]): FigmaTarget {
  if (links.length === 0) throw new Error('No Figma link given.');
  const files = new Set(links.map(link => link.fileKey));
  if (files.size > 1) throw new Error('The Figma links point to different files. Link frames from one file.');
  const nodeIds = [...new Set(links.flatMap(link => (link.nodeId ? [link.nodeId] : [])))];
  // A link to the whole file means everything in it.
  return { fileKey: links[0].fileKey, nodeIds: links.some(link => !link.nodeId) ? [] : nodeIds };
}

type SelectedFrame = { id: string; name: string; pageName: string };

/**
 * Frames to build from. Linked pages and sections (also nested sections)
 * contribute their frames; linked top-level frames are used as they are; a
 * node deeper than that (e.g. one section of a frame) is built from directly.
 * Without node IDs: every top-level frame in the file. At most MAX_FRAMES.
 */
export function selectFrames(document: FigmaNode, nodeIds: string[] | string | null): { frames: SelectedFrame[]; truncated: boolean } {
  const ids = nodeIds === null ? [] : Array.isArray(nodeIds) ? nodeIds : [nodeIds];
  const pages = (document.children ?? []).filter(page => page.type === 'CANVAS');
  const framesIn = (node: FigmaNode, pageName: string): SelectedFrame[] =>
    (node.children ?? []).flatMap(child => {
      if (child.visible === false) return [];
      if (child.type === 'SECTION') return framesIn(child, pageName);
      return FRAME_TYPES.has(child.type) ? [{ id: child.id, name: child.name, pageName }] : [];
    });
  // Containers (pages and sections) and top-level frames, by ID.
  const found = new Map<string, { node: FigmaNode; pageName: string; container: boolean }>();
  const index = (node: FigmaNode, pageName: string) => {
    for (const child of node.children ?? []) {
      if (child.type === 'SECTION') {
        found.set(child.id, { node: child, pageName, container: true });
        index(child, pageName);
      } else if (FRAME_TYPES.has(child.type)) {
        found.set(child.id, { node: child, pageName, container: false });
      }
    }
  };
  for (const page of pages) {
    found.set(page.id, { node: page, pageName: page.name, container: true });
    index(page, page.name);
  }

  let frames: SelectedFrame[];
  if (ids.length === 0) {
    frames = pages.flatMap(page => framesIn(page, page.name));
  } else {
    frames = ids.flatMap(id => {
      const entry = found.get(id);
      if (!entry) return [{ id, name: id, pageName: '' }];
      return entry.container ? framesIn(entry.node, entry.pageName) : [{ id, name: entry.node.name, pageName: entry.pageName }];
    });
  }
  const unique = [...new Map(frames.map(frame => [frame.id, frame])).values()];
  return { frames: unique.slice(0, MAX_FRAMES), truncated: unique.length > MAX_FRAMES };
}

/**
 * The file tree with pages, top-level nodes and their children, plus the
 * contents of sections nested deeper than that (fetched separately).
 */
async function loadDocument(figma: FigmaClient, fileKey: string) {
  const file = await figma.getFile(fileKey, { depth: 3 });
  for (let round = 0; round < 3; round++) {
    const unloaded: FigmaNode[] = [];
    const collect = (node: FigmaNode) => {
      for (const child of node.children ?? []) {
        if (child.type === 'SECTION' && child.children === undefined) unloaded.push(child);
        else if (child.type === 'SECTION' || child.type === 'CANVAS') collect(child);
      }
    };
    for (const page of file.document.children ?? []) collect(page);
    if (unloaded.length === 0) break;
    const loaded = await figma.getNodes(fileKey, unloaded.slice(0, 50).map(node => node.id), { depth: 2 });
    for (const node of unloaded) node.children = loaded[node.id]?.children ?? [];
  }
  return file;
}

/** Frames that show an interface state shared by every page (e.g. the open mobile menu), not a page. */
export const SHARED_UI_PAGE = 'Shared UI';
const UI_STATE_NAME = /(^|[\s_-])(menu|nav|navigation|modal|overlay|popup|pop-up|dialog|drawer)([\s_-]|$)/i;
const BREAKPOINT_IN_NAME = /(^|[\s_\-(/])(desktop|tablet|mobile|phone)(?=$|[\s_\-)/])/i;

/**
 * Assigns site pages and breakpoints. Frames named "<Page> / <Breakpoint>" are
 * used as named. Otherwise: the breakpoint comes from the name when it says
 * desktop, tablet or mobile (e.g. "Travel-Stay-tablet"), else from the width;
 * the page is the name without that word; menus, overlays and dialogs are
 * shared UI, not pages; a lone frame is the home page.
 */
export function assignPages(frames: { id: string; name: string; width: number }[]): { id: string; page: string; breakpoint: Breakpoint; inferred: boolean }[] {
  const unconventional = frames.filter(frame => !parseFrameName(frame.name));
  return frames.map(frame => {
    const parsed = parseFrameName(frame.name);
    if (parsed) return { id: frame.id, ...parsed, inferred: false };
    const named = frame.name.match(BREAKPOINT_IN_NAME)?.[2]?.toLowerCase();
    const breakpoint: Breakpoint = named === 'desktop' ? 'desktop' : named === 'tablet' ? 'tablet' : named ? 'mobile' : breakpointForWidth(frame.width);
    if (UI_STATE_NAME.test(frame.name)) return { id: frame.id, page: SHARED_UI_PAGE, breakpoint, inferred: true };
    const page =
      unconventional.length === 1
        ? 'Home'
        : frame.name.replace(BREAKPOINT_IN_NAME, '$1').replace(/\(\s*\)/g, '').replace(/^[\s_-]+|[\s_\-(/]+$/g, '').trim() || frame.name;
    return { id: frame.id, page, breakpoint, inferred: true };
  });
}

function nodeStyle(node: FigmaNode): Record<string, string | number> {
  const style: Record<string, string | number> = {};
  const box = node.absoluteBoundingBox;
  if (box) {
    style.width = Math.round(box.width);
    style.height = Math.round(box.height);
  }
  const fill = solidFill(node);
  if (fill?.color) {
    style.color = hex(fill.color);
    const alpha = (fill.color.a ?? 1) * (fill.opacity ?? 1);
    if (alpha < 0.99) style.opacity = Math.round(alpha * 100) / 100;
  }
  const n = node as Record<string, unknown>;
  if (node.type === 'TEXT') {
    const text = (n.style ?? {}) as Record<string, unknown>;
    for (const key of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeightPx', 'letterSpacing', 'textCase', 'textAlignHorizontal', 'italic'] as const) {
      const value = text[key];
      if (typeof value === 'string' || typeof value === 'number') style[key] = typeof value === 'number' ? Math.round(value * 10) / 10 : value;
      if (typeof value === 'boolean' && value) style[key] = 'true';
    }
  } else {
    for (const key of ['layoutMode', 'itemSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'primaryAxisAlignItems', 'counterAxisAlignItems', 'cornerRadius', 'layoutWrap'] as const) {
      const value = n[key];
      if ((typeof value === 'number' && value !== 0) || (typeof value === 'string' && value !== 'NONE')) style[key] = value;
    }
    const stroke = visiblePaints(n.strokes).find(paint => paint.type === 'SOLID' && paint.color);
    if (stroke?.color) style.border = `${n.strokeWeight ?? 1}px ${hex(stroke.color)}`;
  }
  return style;
}

/** One readable line per node, indented by depth. */
function outlineLine(node: FigmaNode, style: Record<string, string | number>, asset: string | undefined, depth: number): string {
  const indent = '  '.repeat(depth);
  const size = style.width ? `${style.width}×${style.height}` : '';
  if (node.type === 'TEXT') {
    const text = String(node.characters ?? '').replace(/\s+/g, ' ').trim();
    const type = [style.fontFamily, style.fontSize, style.fontWeight].filter(Boolean).join(' ');
    const extras = [style.color, style.lineHeightPx && `line ${style.lineHeightPx}`, style.letterSpacing && `tracking ${style.letterSpacing}`, style.textCase && String(style.textCase).toLowerCase(), style.textAlignHorizontal && style.textAlignHorizontal !== 'LEFT' && String(style.textAlignHorizontal).toLowerCase()].filter(Boolean);
    return `${indent}- text "${text}" (${[type, ...extras].join(', ')})`;
  }
  if (asset) return `${indent}- image "${node.name}" → \`${asset}\` (${[size, style.cornerRadius && `radius ${style.cornerRadius}`].filter(Boolean).join(', ')})`;
  const layout = style.layoutMode ? String(style.layoutMode).toLowerCase() : null;
  const padding = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'].map(key => Number(style[key] ?? 0));
  const details = [
    layout,
    style.itemSpacing && `gap ${style.itemSpacing}`,
    padding.some(Boolean) && `padding ${padding.join(' ')}`,
    style.primaryAxisAlignItems && `justify ${String(style.primaryAxisAlignItems).toLowerCase()}`,
    style.counterAxisAlignItems && `align ${String(style.counterAxisAlignItems).toLowerCase()}`,
    style.color && `bg ${style.color}`,
    style.border && `border ${style.border}`,
    style.cornerRadius && `radius ${style.cornerRadius}`,
    size,
  ].filter(Boolean);
  return `${indent}- **${node.name}** (${node.type.toLowerCase()}${details.length ? `, ${details.join(', ')}` : ''})`;
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'image'
  );
}

async function download(fetchImpl: FetchLike, url: string, maxBytes = 15_000_000): Promise<{ bytes: Uint8Array; contentType: string }> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error(`Download too large (${bytes.byteLength} bytes)`);
  return { bytes, contentType: response.headers.get('content-type') ?? '' };
}

const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg' };

export type ExtractOptions = {
  /** Where to write frame and section renders (PNG). Omit to skip rendering. */
  renderDir?: string;
  /** Site work copy; photos are written to <siteDir>/src/assets/images/. Omit to skip downloads. */
  siteDir?: string;
  fetchImpl?: FetchLike;
};

export async function extractDesign(figma: FigmaClient, linkOrTarget: FigmaLink | FigmaTarget, options: ExtractOptions = {}): Promise<ExtractedDesign> {
  const link = 'nodeIds' in linkOrTarget ? linkOrTarget : figmaTarget([linkOrTarget]);
  const fetchImpl = options.fetchImpl ?? fetch;
  const warnings: string[] = [];
  const file = await loadDocument(figma, link.fileKey);
  const { frames: selected, truncated } = selectFrames(file.document, link.nodeIds);
  if (selected.length === 0) {
    throw new Error('No frames found at this link. Link the frames themselves, or a page or section that contains them (right-click → Copy link to selection).');
  }
  if (truncated) warnings.push(`Only the first ${MAX_FRAMES} frames are used; link fewer frames or split the design.`);

  const trees = await figma.getNodes(link.fileKey, selected.map(frame => frame.id));
  const roots = selected.flatMap(frame => (trees[frame.id] ? [{ ...frame, node: trees[frame.id] }] : []));
  const assignments = assignPages(roots.map(root => ({ id: root.id, name: root.node.name, width: root.node.absoluteBoundingBox?.width ?? 1440 })));
  if (assignments.some(assignment => assignment.page === SHARED_UI_PAGE)) {
    warnings.push(`Treated as shared UI on every page, not as pages: ${assignments.filter(a => a.page === SHARED_UI_PAGE).map(a => `"${roots.find(r => r.id === a.id)?.node.name}"`).join(', ')}.`);
  }
  if (assignments.some(assignment => assignment.inferred)) {
    warnings.push(
      `Frames aren't named "<Page> / <Breakpoint>"; pages were inferred: ${assignments.map(a => `"${roots.find(r => r.id === a.id)?.node.name}" → ${a.page} (${a.breakpoint})`).join(', ')}.`,
    );
  }
  if (!assignments.some(assignment => assignment.breakpoint === 'mobile')) {
    warnings.push('No mobile frames: the mobile layout will be derived from the desktop design.');
  }

  // Photos used as image fills: download once per imageRef.
  const imageUrls = options.siteDir ? await figma.getImageFills(link.fileKey) : {};
  const assetByRef = new Map<string, string>();
  const usedNames = new Set<string>();
  const assets: ExtractedAsset[] = [];

  const palette = new Map<string, { textUses: number; fillUses: number }>();
  const typography = new Map<string, { family: string; weight: number; size: number; uses: number }>();
  const frames: DesignFrame[] = [];
  const extracted: ExtractedFrame[] = [];

  for (const root of roots) {
    const assignment = assignments.find(candidate => candidate.id === root.id)!;
    const nodes: Record<string, DesignNode> = {};
    const lines: string[] = [];

    const walk = async (node: FigmaNode, parentId: string | null, depth: number) => {
      if (node.visible === false) return;
      const style = nodeStyle(node);
      let asset: string | undefined;
      const image = imageFill(node);
      if (image?.imageRef && options.siteDir) {
        asset = assetByRef.get(image.imageRef);
        const url = imageUrls[image.imageRef];
        if (!asset && url) {
          try {
            const { bytes, contentType } = await download(fetchImpl, url);
            const ext = EXTENSIONS[contentType.split(';')[0].trim()] ?? 'png';
            let base = slugify(node.name);
            for (let i = 2; usedNames.has(base); i++) base = `${slugify(node.name)}-${i}`;
            usedNames.add(base);
            const dir = join(options.siteDir, 'src', 'assets', 'images');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${base}.${ext}`), bytes);
            asset = `src/assets/images/${base}.${ext}`;
            assetByRef.set(image.imageRef, asset);
            assets.push({ nodeId: node.id, name: node.name, path: asset });
          } catch (error) {
            warnings.push(`Couldn't download image "${node.name}": ${(error as Error).message}`);
          }
        }
      }

      if (typeof style.color === 'string') {
        const entry = palette.get(style.color) ?? { textUses: 0, fillUses: 0 };
        if (node.type === 'TEXT') entry.textUses++;
        else entry.fillUses++;
        palette.set(style.color, entry);
      }
      if (node.type === 'TEXT' && typeof style.fontFamily === 'string') {
        const key = `${style.fontFamily}|${style.fontWeight}|${style.fontSize}`;
        const entry = typography.get(key) ?? { family: style.fontFamily, weight: Number(style.fontWeight ?? 400), size: Number(style.fontSize ?? 16), uses: 0 };
        entry.uses++;
        typography.set(key, entry);
      }

      nodes[node.id] = {
        id: node.id,
        parentId,
        type: node.type,
        name: node.name,
        ...(node.type === 'TEXT' ? { text: String(node.characters ?? '') } : {}),
        ...(typeof node.componentId === 'string' ? { componentId: node.componentId } : {}),
        ...(asset ? { asset } : {}),
        style,
      };
      if (lines.length < MAX_OUTLINE_LINES) lines.push(outlineLine(node, style, asset, depth));
      // Children of an image node are decoration on top of the photo; still walk them.
      for (const child of node.children ?? []) await walk(child, node.id, depth + 1);
    };
    await walk(root.node, null, 0);
    if (lines.length >= MAX_OUTLINE_LINES) lines.push('- … (outline truncated)');

    const width = Math.round(root.node.absoluteBoundingBox?.width ?? 1440);
    const height = Math.round(root.node.absoluteBoundingBox?.height ?? 1);
    frames.push({ id: root.id, name: root.node.name, page: assignment.page, breakpoint: assignment.breakpoint, width, height, nodes });
    extracted.push({
      id: root.id,
      name: root.node.name,
      page: assignment.page,
      breakpoint: assignment.breakpoint,
      inferred: assignment.inferred,
      width,
      height,
      render: null,
      sections: (root.node.children ?? [])
        .filter(child => child.visible !== false)
        .map(child => ({
          id: child.id,
          name: child.name,
          width: Math.round(child.absoluteBoundingBox?.width ?? width),
          height: Math.round(child.absoluteBoundingBox?.height ?? 1),
          render: null,
        })),
      outline: lines.join('\n'),
    });
  }

  if (options.renderDir) await renderFrames(figma, link.fileKey, extracted, options.renderDir, fetchImpl, warnings);

  const spec = DesignSpecSchema.parse({
    fileKey: link.fileKey,
    fileName: file.name,
    version: file.version,
    lastModified: file.lastModified,
    palette: [...palette.entries()]
      .map(([color, uses]) => ({ hex: color, ...uses }))
      .sort((a, b) => b.textUses + b.fillUses - (a.textUses + a.fillUses)),
    typography: [...typography.values()].sort((a, b) => b.size - a.size),
    frames: Object.fromEntries(frames.map(frame => [frame.id, frame])),
    components: Object.fromEntries(
      Object.entries(file.components ?? {})
        .filter(([id]) => /^I?\d+:\d+/.test(id))
        .map(([id, component]) => [id, { id, name: component.name, description: component.description || undefined }]),
    ),
  });
  return { spec, frames: extracted, assets, warnings };
}

/**
 * Image limits for the model: Claude accepts images up to 8000px a side, and
 * when a request has more than 20 images, up to 2000px. Frame renders (for the
 * planner, few per request) stay under 7900px; section renders (for the
 * builder, many per request) under 2000px. JPEG keeps photo-heavy designs small.
 */
const MAX_FRAME_SIDE = 7900;
export const MAX_SECTION_SIDE = 2000;
const MAX_RENDER_BYTES = 4_500_000;

type RenderTarget = { id: string; width: number; height: number; maxSide: number; set: (path: string) => void };

/** Renders each frame and its top-level sections to JPEG files in renderDir, scaled down to fit the model's limits. */
async function renderFrames(
  figma: FigmaClient,
  fileKey: string,
  frames: ExtractedFrame[],
  renderDir: string,
  fetchImpl: FetchLike,
  warnings: string[],
): Promise<void> {
  mkdirSync(renderDir, { recursive: true });
  const targets: RenderTarget[] = frames.flatMap(frame => [
    { id: frame.id, width: frame.width, height: frame.height, maxSide: MAX_FRAME_SIDE, set: (path: string) => (frame.render = path) },
    ...frame.sections.map(section => ({ id: section.id, width: section.width, height: section.height, maxSide: MAX_SECTION_SIDE, set: (path: string) => (section.render = path) })),
  ]);
  // Figma takes one scale per request: group targets by the scale they need.
  const scaleFor = (target: RenderTarget, factor = 1) => Math.max(0.05, Math.min(1, target.maxSide / Math.max(target.width, target.height, 1)) * factor);
  const render = async (batch: RenderTarget[], factor: number): Promise<RenderTarget[]> => {
    const tooLarge: RenderTarget[] = [];
    const groups = new Map<number, RenderTarget[]>();
    for (const target of batch) {
      const scale = Math.floor(scaleFor(target, factor) * 100) / 100;
      groups.set(scale, [...(groups.get(scale) ?? []), target]);
    }
    for (const [scale, group] of groups) {
      for (let i = 0; i < group.length; i += 40) {
        const chunk = group.slice(i, i + 40);
        let urls: Record<string, string | null>;
        try {
          urls = await figma.renderImages(fileKey, chunk.map(target => target.id), { format: 'jpg', scale });
        } catch (error) {
          warnings.push(`Couldn't render frames: ${(error as Error).message}`);
          continue;
        }
        for (const target of chunk) {
          const url = urls[target.id];
          if (!url) continue;
          try {
            const { bytes } = await download(fetchImpl, url, 30_000_000);
            if (bytes.length > MAX_RENDER_BYTES) {
              tooLarge.push(target);
              continue;
            }
            const path = join(renderDir, `${target.id.replace(/[^0-9a-z]+/gi, '-')}.jpg`);
            writeFileSync(path, bytes);
            target.set(path);
          } catch (error) {
            warnings.push(`Couldn't download render of ${target.id}: ${(error as Error).message}`);
          }
        }
      }
    }
    return tooLarge;
  };
  // Very detailed renders get a second try at half the size.
  const retry = await render(targets, 1);
  const failed = retry.length ? await render(retry, 0.5) : [];
  if (failed.length) warnings.push(`Some renders were too large to show the agents and were left out: ${failed.map(target => target.id).join(', ')}`);
}

/** Short summary for the chat: what the factory found and will build. */
export function summarizeDesign(design: ExtractedDesign): string {
  const lines = [`**${design.spec.fileName}**`, ''];
  for (const frame of design.frames) {
    lines.push(`- **${frame.page}** page (${frame.breakpoint}, from frame "${frame.name}"): ${frame.sections.map(section => section.name).join(', ')}`);
  }
  const fonts = [...new Set(design.spec.typography.map(entry => entry.family))];
  if (fonts.length) lines.push('', `**Fonts:** ${fonts.join(', ')}`);
  if (design.spec.palette.length) lines.push(`**Colors:** ${design.spec.palette.slice(0, 8).map(entry => entry.hex).join(', ')}`);
  const images = design.frames.reduce((count, frame) => count + (frame.outline.match(/^\s*- image /gm)?.length ?? 0), 0);
  if (images) lines.push(`**Images:** ${images}`);
  if (design.warnings.length) lines.push('', ...design.warnings.map(warning => `Note: ${warning}`));
  return lines.join('\n');
}

export function writeDesignFiles(siteDir: string, design: ExtractedDesign): void {
  const dir = join(siteDir, '.factory');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'design-spec.json'), `${JSON.stringify(design.spec, null, 2)}\n`);
  writeFileSync(
    join(dir, 'figma-version.json'),
    `${JSON.stringify({ version: design.spec.version, lastModified: design.spec.lastModified, syncedAt: new Date().toISOString() }, null, 2)}\n`,
  );
}
