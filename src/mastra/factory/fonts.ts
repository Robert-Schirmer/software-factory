import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FetchLike } from '../integrations/http';

/**
 * Self-hosts the design's fonts: downloads them from Google Fonts into the
 * site's public/fonts/ and writes src/styles/fonts.css with @font-face rules.
 * The deployed site then makes no requests to Google. Runs as step code (with
 * network), never inside the builder's sandbox.
 */

// Google Fonts serves WOFF2 only to browsers that support it.
const MODERN_BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const SYSTEM_FONTS = new Set(['inter var', 'system-ui', 'arial', 'helvetica', 'helvetica neue', 'georgia', 'times new roman', 'sf pro', 'sf pro text', 'sf pro display', 'segoe ui']);

export type FontRequest = { family: string; weights: number[] };
export type FontResult = { css: string; files: string[]; hosted: string[]; missing: string[] };

const kebab = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Keeps the latin subset of each @font-face block (enough for English sites, and small). */
export function parseFontFaces(css: string): { subset: string; block: string; url: string; weight: string }[] {
  const faces: { subset: string; block: string; url: string; weight: string }[] = [];
  const pattern = /\/\*\s*([a-z-]+)\s*\*\/\s*(@font-face\s*\{[^}]*\})/g;
  for (const match of css.matchAll(pattern)) {
    const block = match[2];
    const url = block.match(/url\((https:\/\/[^)]+\.woff2)\)/)?.[1];
    const weight = block.match(/font-weight:\s*([^;]+);/)?.[1]?.trim() ?? '400';
    if (url) faces.push({ subset: match[1], block, url, weight });
  }
  return faces.filter(face => face.subset === 'latin');
}

export async function selfHostFonts(siteDir: string, requests: FontRequest[], fetchImpl: FetchLike = fetch): Promise<FontResult> {
  const result: FontResult = { css: '', files: [], hosted: [], missing: [] };
  const blocks: string[] = [];
  const downloaded = new Map<string, string>();

  for (const request of requests) {
    if (SYSTEM_FONTS.has(request.family.toLowerCase())) continue;
    const weights = [...new Set(request.weights.map(weight => Math.round(weight / 100) * 100))].sort((a, b) => a - b);
    const query = `family=${encodeURIComponent(request.family).replace(/%20/g, '+')}:wght@${weights.join(';')}&display=swap`;
    const response = await fetchImpl(`https://fonts.googleapis.com/css2?${query}`, {
      headers: { 'User-Agent': MODERN_BROWSER },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      result.missing.push(request.family);
      continue;
    }
    const faces = parseFontFaces(await response.text());
    if (faces.length === 0) {
      result.missing.push(request.family);
      continue;
    }
    for (const face of faces) {
      // Variable fonts return the same file for several weights; download once.
      let local = downloaded.get(face.url);
      if (!local) {
        const file = await fetchImpl(face.url, { signal: AbortSignal.timeout(60_000) });
        if (!file.ok) throw new Error(`Downloading ${request.family} failed: HTTP ${file.status}`);
        const name = `${kebab(request.family)}-${kebab(face.weight)}-${downloaded.size + 1}.woff2`;
        mkdirSync(join(siteDir, 'public', 'fonts'), { recursive: true });
        writeFileSync(join(siteDir, 'public', 'fonts', name), new Uint8Array(await file.arrayBuffer()));
        local = `/fonts/${name}`;
        downloaded.set(face.url, local);
        result.files.push(`public/fonts/${name}`);
      }
      blocks.push(face.block.replace(face.url, local));
    }
    result.hosted.push(request.family);
  }

  result.css = `/* Self-hosted fonts (from Google Fonts, latin subset), written by the software factory. */\n${blocks.join('\n')}\n`;
  writeFileSync(join(siteDir, 'src', 'styles', 'fonts.css'), result.css);
  return result;
}

/** Families and weights used by the design, for selfHostFonts. */
export function fontRequestsFromTypography(typography: { family: string; weight: number }[]): FontRequest[] {
  const byFamily = new Map<string, Set<number>>();
  for (const entry of typography) {
    const weights = byFamily.get(entry.family) ?? new Set<number>();
    weights.add(entry.weight);
    byFamily.set(entry.family, weights);
  }
  return [...byFamily.entries()].map(([family, weights]) => ({ family, weights: [...weights] }));
}
