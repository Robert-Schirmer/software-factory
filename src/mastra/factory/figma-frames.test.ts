import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FigmaClient, FigmaNode } from '../integrations/figma';
import { parseFigmaUrl } from '../integrations/figma';
import { SHARED_UI_PAGE, assignPages, extractDesign, figmaTarget, selectFrames } from './figma-extract';
import { messageWithImages, rendersForPages } from './pipeline';

/** A design like the wedding site: frames inside a section, one nested section, one very tall desktop frame. */
const box = (width: number, height: number) => ({ x: 0, y: 0, width, height });
const section = (id: string, name: string, width: number, height: number): FigmaNode => ({
  id,
  name,
  type: 'FRAME',
  absoluteBoundingBox: box(width, height),
  children: [{ id: `${id}9`, name: 'Title', type: 'TEXT', characters: name, absoluteBoundingBox: box(width, 80) }],
});
const frame = (id: string, name: string, width: number, height: number): FigmaNode => ({
  id,
  name,
  type: 'FRAME',
  absoluteBoundingBox: box(width, height),
  children: [section(`${id}1`, 'section-hero', width, Math.min(height, 2600)), section(`${id}2`, 'footer', width, 400)],
});
const FRAMES: Record<string, FigmaNode> = {
  '147:326': frame('147:326', 'E&N_2027-desktop', 1440, 12000),
  '152:1509': frame('152:1509', 'E&N_2027-tablet', 834, 9000),
  '147:777': frame('147:777', 'E&N_2027-mobile', 390, 8000),
  '165:470': frame('165:470', 'Menu-mobile-open', 390, 844),
  '155:168': frame('155:168', 'Travel-Stay-desktop', 1440, 5000),
  '155:292': frame('155:292', 'Travel-Stay-mobile', 390, 6000),
};
const shallow = (node: FigmaNode): FigmaNode => ({ ...node, children: undefined });

function fakeDocument(): FigmaNode {
  return {
    id: '0:0',
    name: 'Document',
    type: 'DOCUMENT',
    children: [
      {
        id: '0:1',
        name: 'Design',
        type: 'CANVAS',
        children: [
          {
            id: '147:325',
            name: 'Wedding site',
            type: 'SECTION',
            children: [
              shallow(FRAMES['147:326']),
              shallow(FRAMES['152:1509']),
              shallow(FRAMES['147:777']),
              shallow(FRAMES['165:470']),
              // Nested deeper than the file request returns: loaded separately.
              { id: '155:100', name: 'Travel', type: 'SECTION' },
            ],
          },
        ],
      },
    ],
  };
}

function fakeFigma() {
  const calls = { renders: [] as { ids: string[]; format?: string; scale?: number }[], nodes: [] as string[][] };
  const client = {
    getFile: async () => ({ name: 'Ellie & Nikko', lastModified: '2026-12-01T00:00:00Z', version: '1', document: fakeDocument(), components: {}, styles: {} }),
    getNodes: async (_key: string, ids: string[]) => {
      calls.nodes.push(ids);
      return Object.fromEntries(
        ids.map(id => [id, id === '155:100' ? { id, name: 'Travel', type: 'SECTION', children: [shallow(FRAMES['155:168']), shallow(FRAMES['155:292'])] } : FRAMES[id]]),
      );
    },
    getImageFills: async () => ({}),
    renderImages: async (_key: string, ids: string[], options: { format?: 'png' | 'jpg' | 'svg'; scale?: number } = {}) => {
      calls.renders.push({ ids, ...options });
      return Object.fromEntries(ids.map(id => [id, `https://render.example/${id}?scale=${options.scale}`]));
    },
  } as unknown as FigmaClient;
  return { client, calls };
}

const links = (...ids: string[]) =>
  ids.map(id => parseFigmaUrl(`https://www.figma.com/design/PXnZ3Rz1rhOIvFrv52jOnP/Wedding?node-id=${id.replace(':', '-')}&m=dev`)!);

describe('selecting frames', () => {
  it('finds the frames inside a linked section, including nested sections', async () => {
    const { client } = fakeFigma();
    const design = await extractDesign(client, links('147:325')[0]);
    expect(design.frames.map(f => f.name)).toEqual([
      'E&N_2027-desktop',
      'E&N_2027-tablet',
      'E&N_2027-mobile',
      'Menu-mobile-open',
      'Travel-Stay-desktop',
      'Travel-Stay-mobile',
    ]);
  });

  it('uses every linked frame from several links, once each', async () => {
    const { client } = fakeFigma();
    const design = await extractDesign(client, figmaTarget(links('147:326', '152:1509', '147:777', '147:326')));
    expect(design.frames.map(f => `${f.page} (${f.breakpoint})`)).toEqual(['E&N_2027 (desktop)', 'E&N_2027 (tablet)', 'E&N_2027 (mobile)']);
  });

  it('refuses links into different files, and reads a whole-file link as everything', () => {
    const other = parseFigmaUrl('https://www.figma.com/design/OTHERFILE123/x?node-id=1-2')!;
    expect(() => figmaTarget([...links('147:326'), other])).toThrow('different files');
    const whole = parseFigmaUrl('https://www.figma.com/design/PXnZ3Rz1rhOIvFrv52jOnP/Wedding')!;
    expect(figmaTarget([...links('147:326'), whole]).nodeIds).toEqual([]);
  });

  it('caps the number of frames and says so', () => {
    const many: FigmaNode = {
      id: '0:0',
      name: 'Doc',
      type: 'DOCUMENT',
      children: [{ id: '0:1', name: 'P', type: 'CANVAS', children: Array.from({ length: 14 }, (_, i) => shallow(frame(`9:${i}`, `F${i}`, 1440, 900))) }],
    };
    expect(selectFrames(many, null)).toMatchObject({ truncated: true });
    expect(selectFrames(many, null).frames).toHaveLength(12);
  });
});

describe('assigning pages and breakpoints', () => {
  it('reads the breakpoint from names like "Travel-Stay-tablet" and treats menus as shared UI', () => {
    const assigned = assignPages([
      { id: 'a', name: 'E&N_2027-desktop', width: 1440 },
      { id: 'b', name: 'Travel-Stay-tablet', width: 1440 },
      { id: 'c', name: 'Our Story (mobile)', width: 1440 },
      { id: 'd', name: 'Menu-mobile-open', width: 390 },
      { id: 'e', name: 'Contact', width: 700 },
      { id: 'f', name: 'About / Mobile', width: 1440 },
    ]);
    expect(assigned.map(({ page, breakpoint }) => `${page}|${breakpoint}`)).toEqual([
      'E&N_2027|desktop',
      'Travel-Stay|tablet',
      'Our Story|mobile',
      `${SHARED_UI_PAGE}|mobile`,
      'Contact|tablet',
      'About|mobile',
    ]);
  });

  it('a lone unnamed frame is the home page', () => {
    expect(assignPages([{ id: 'a', name: 'Frame 12', width: 1440 }])[0]).toMatchObject({ page: 'Home', breakpoint: 'desktop' });
  });
});

describe('rendering for the model', () => {
  it('renders JPEGs scaled to the image limits: frames under 7900px, sections under 2000px', async () => {
    const { client, calls } = fakeFigma();
    const fetchImpl = (async () => new Response(new Uint8Array(1000), { headers: { 'content-type': 'image/jpeg' } })) as never;
    const design = await extractDesign(client, figmaTarget(links('147:326')), { renderDir: mkdtempSync(join(tmpdir(), 'renders-')), fetchImpl });
    expect(calls.renders.every(call => call.format === 'jpg')).toBe(true);
    const scaleOf = (id: string) => calls.renders.find(call => call.ids.includes(id))?.scale;
    expect(scaleOf('147:326')).toBeCloseTo(0.65, 2); // 12000px tall → 7800px
    expect(scaleOf('147:3261')).toBeCloseTo(0.76, 2); // 2600px tall section → 1976px
    expect(scaleOf('147:3262')).toBe(1);
    expect(design.frames[0].render).toMatch(/\.jpg$/);
  });

  it('retries renders over the size limit at half the size, then leaves them out with a note', async () => {
    const { client, calls } = fakeFigma();
    const fetchImpl = (async (url: string) =>
      new Response(new Uint8Array(url.includes('147:326?') ? 6_000_000 : 1000), { headers: { 'content-type': 'image/jpeg' } })) as never;
    const design = await extractDesign(client, figmaTarget(links('147:326')), { renderDir: mkdtempSync(join(tmpdir(), 'renders-')), fetchImpl });
    expect(calls.renders.filter(call => call.ids.includes('147:326')).map(call => call.scale)).toEqual([0.65, 0.32]);
    expect(design.frames[0].render).toBeNull();
    expect(design.warnings.join(' ')).toContain('too large');
  });
});

describe('messageWithImages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'images-'));
  const image = (name: string, size: number) => {
    const path = join(dir, name);
    writeFileSync(path, new Uint8Array(size));
    return { label: name, path };
  };

  it('keeps within the per-request limits and lists what was left out', () => {
    const images = [image('big.png', 6_000_000), ...Array.from({ length: 25 }, (_, i) => image(`s${i}.jpg`, 10_000))];
    const [message] = messageWithImages('Build it', images) as { content: { type: string; text?: string; mimeType?: string }[] }[];
    const shown = message.content.filter(part => part.type === 'image');
    expect(shown).toHaveLength(20);
    expect(shown[0].mimeType).toBe('image/jpeg');
    expect(message.content.at(-1)?.text).toMatch(/^Not shown \(image limits\).*big\.png.*s20\.jpg/);
  });

  it('picks the renders of the pages being built, plus shared UI', () => {
    const renders = [
      { label: 'home hero', page: 'E&N_2027' },
      { label: 'travel hero', page: 'Travel-Stay' },
      { label: 'menu', page: SHARED_UI_PAGE },
    ];
    expect(rendersForPages(renders, ['E&N_2027 '], SHARED_UI_PAGE).map(render => render.label)).toEqual(['home hero', 'menu']);
    // A plan that names no design page (or a wrong one) gets every render.
    expect(rendersForPages(renders, [undefined, 'Home'], SHARED_UI_PAGE)).toHaveLength(3);
  });

  it('caps the total size of a request', () => {
    const images = Array.from({ length: 6 }, (_, i) => image(`m${i}.jpg`, 4_000_000));
    const [message] = messageWithImages('x', images) as { content: { type: string }[] }[];
    expect(message.content.filter(part => part.type === 'image')).toHaveLength(5);
  });
});
