import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { distFile, launchBrowser, routesForChangedFiles, screenshotBuiltSite } from './screenshots';
import { screenshotsMarkdown, type VisualCheckResult, type WorkCopy } from './pipeline';

const browserInstalled = await launchBrowser().then(browser => browser.close().then(() => true), () => false);

function fixtureSite() {
  const siteDir = mkdtempSync(join(tmpdir(), 'screenshot-site-'));
  const dist = join(siteDir, 'dist');
  mkdirSync(join(dist, 'about'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body><h1>Home</h1><img src="https://cdn.example.com/x.png"></body></html>');
  writeFileSync(join(dist, 'style.css'), 'body { font-family: sans-serif; background: #eee; }');
  writeFileSync(join(dist, 'about', 'index.html'), '<!doctype html><html><body><div style="width: 900px">Too wide on phones</div></body></html>');
  return siteDir;
}

describe('distFile', () => {
  const siteDir = fixtureSite();
  const dist = join(siteDir, 'dist');
  it('finds pages in Astro directory format and assets', () => {
    expect(distFile(dist, '/')).toBe(join(dist, 'index.html'));
    expect(distFile(dist, '/about')).toBe(join(dist, 'about', 'index.html'));
    expect(distFile(dist, '/about/')).toBe(join(dist, 'about', 'index.html'));
    expect(distFile(dist, '/style.css')).toBe(join(dist, 'style.css'));
    expect(distFile(dist, '/missing')).toBeNull();
  });
  it('never leaves dist/', () => {
    expect(distFile(dist, '/../package.json')).toBeNull();
    expect(distFile(dist, '/%2e%2e/%2e%2e/etc/passwd')).toBeNull();
    expect(distFile(dist, '/%E0%A4%A')).toBeNull();
  });
});

describe('routesForChangedFiles', () => {
  it('maps changed pages to routes and shared parts to the home page', () => {
    expect(routesForChangedFiles(['src/pages/about.astro'])).toEqual(['/about']);
    expect(routesForChangedFiles(['src/pages/index.astro', 'src/pages/blog/index.astro'])).toEqual(['/', '/blog']);
    expect(routesForChangedFiles(['src/pages/myindex.astro'])).toEqual(['/myindex']);
    expect(routesForChangedFiles(['src/components/Footer.astro', 'src/pages/contact.astro'])).toEqual(['/contact', '/']);
    expect(routesForChangedFiles(['src/pages/[slug].astro', 'src/pages/404.astro'])).toEqual(['/']);
    expect(routesForChangedFiles(['.factory/site.json'])).toEqual(['/']);
  });
});

describe.skipIf(!browserInstalled)('screenshotBuiltSite', () => {
  it('screenshots pages at both widths, offline, and reports problems', { timeout: 60_000 }, async () => {
    const siteDir = fixtureSite();
    const out = mkdtempSync(join(tmpdir(), 'screenshots-'));
    const result = await screenshotBuiltSite(siteDir, ['/', '/about', '/gone'], out);
    expect(result.shots.map(shot => `${shot.route} ${shot.viewport}`)).toEqual(['/ desktop', '/about desktop', '/ mobile', '/about mobile']);
    for (const shot of result.shots) expect(existsSync(shot.path)).toBe(true);
    expect(result.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('outside the site: https://cdn.example.com'),
        'Page /gone doesn\'t exist in the build.',
        expect.stringMatching(/^Page \/about scrolls sideways on mobile/),
      ]),
    );
  });
});

describe('screenshotsMarkdown', () => {
  const result: VisualCheckResult = {
    shots: [
      { route: '/', viewport: 'desktop', path: join(tmpdir(), 'home-desktop.png'), label: '' },
      { route: '/', viewport: 'mobile', path: join(tmpdir(), 'home-mobile.png'), label: '' },
    ],
    problems: ['Missing file: /x.png'],
    fixed: true,
    skipped: null,
    checks: null,
    reverted: [],
  };
  for (const shot of result.shots) writeFileSync(shot.path, 'png');
  const work = (upload: () => Promise<{ url: string; markdown: string }>) => ({ project: { id: 1 }, gitlab: { uploadFile: upload } }) as unknown as WorkCopy;

  it('uploads screenshots and lays them out per page', async () => {
    let n = 0;
    const { markdown, note } = await screenshotsMarkdown(work(async () => ({ url: `/uploads/${++n}/x.png`, markdown: '' })), result);
    expect(note).toBeNull();
    expect(markdown).toContain('<summary>Screenshots (after the builder fixed what it saw)</summary>');
    expect(markdown).toContain('| `/` | <img src="/uploads/1/x.png" alt="/ desktop" width="420"> | <img src="/uploads/2/x.png" alt="/ mobile" width="160"> |');
    expect(markdown).toContain('- Missing file: /x.png');
  });

  it('leaves screenshots out, with a note, when the upload fails or there are none', async () => {
    expect(await screenshotsMarkdown(work(async () => Promise.reject(new Error('HTTP 413'))), result)).toEqual({
      markdown: '',
      note: "Screenshots couldn't be added to the merge request: HTTP 413",
    });
    expect(await screenshotsMarkdown(work(async () => ({ url: '', markdown: '' })), { ...result, shots: [], skipped: 'No screenshots: x' })).toEqual({
      markdown: '',
      note: 'No screenshots: x',
    });
  });
});
