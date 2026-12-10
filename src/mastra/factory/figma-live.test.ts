import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFigmaClient, parseFigmaUrl } from '../integrations/figma';
import { extractDesign, summarizeDesign } from './figma-extract';
import { selfHostFonts } from './fonts';
import { mkdirSync } from 'node:fs';

/**
 * Live, read-only: extracts the test Figma file. Run with
 *   FIGMA_LIVE=1 FIGMA_TEST_URL=<figma url> npm test -- figma-live
 * Uses FIGMA_TOKEN (or the first FIGMA_KEYS entry) from .env.
 */
function tokenFromDotEnv(): string | undefined {
  const path = new URL('../../../.env', import.meta.url);
  if (!existsSync(path)) return undefined;
  const env = Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(line => /^[A-Z_]+=/.test(line))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]),
  );
  return env.FIGMA_TOKEN || env.FIGMA_KEYS?.split(',')[0]?.split(':').slice(1).join(':');
}

describe.skipIf(!process.env.FIGMA_LIVE)('Figma extraction (live)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'figma-live-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('extracts the test file', { timeout: 120_000 }, async () => {
    const link = parseFigmaUrl(process.env.FIGMA_TEST_URL ?? '');
    expect(link).not.toBeNull();
    const token = tokenFromDotEnv();
    expect(token).toBeTruthy();

    const design = await extractDesign(createFigmaClient({ token: token! }), link!, {
      renderDir: join(dir, 'renders'),
      siteDir: join(dir, 'site'),
    });

    console.log(summarizeDesign(design));
    console.log('\n--- outline (first 60 lines) ---\n' + design.frames[0].outline.split('\n').slice(0, 60).join('\n'));
    console.log('\n--- assets ---\n' + design.assets.map(asset => `${asset.path} ${statSync(join(dir, 'site', asset.path)).size} bytes`).join('\n'));
    console.log('\n--- renders ---\n' + readdirSync(join(dir, 'renders')).map(file => `${file} ${statSync(join(dir, 'renders', file)).size} bytes`).join('\n'));

    expect(design.frames.length).toBeGreaterThan(0);
    expect(design.frames[0].render).toBeTruthy();
    expect(Object.keys(design.spec.frames[design.frames[0].id].nodes).length).toBeGreaterThan(5);
  });

  it('self-hosts Google fonts', { timeout: 60_000 }, async () => {
    const site = join(dir, 'fonts-site');
    mkdirSync(join(site, 'src', 'styles'), { recursive: true });
    const result = await selfHostFonts(site, [
      { family: 'Lora', weights: [400] },
      { family: 'Inter', weights: [400, 500] },
      { family: 'Not A Real Font Family', weights: [400] },
    ]);
    console.log(result.css.slice(0, 600));
    console.log(result.files.map(file => `${file} ${statSync(join(site, file)).size} bytes`).join('\n'));
    expect(result.hosted).toEqual(['Lora', 'Inter']);
    expect(result.missing).toEqual(['Not A Real Font Family']);
    expect(result.css).toContain("font-family: 'Lora'");
    expect(result.css).not.toContain('fonts.gstatic.com');
  });
});
