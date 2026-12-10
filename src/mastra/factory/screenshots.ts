import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import type { Browser, LaunchOptions } from 'playwright';
import { keyStorePath } from '../auth/key-store';

/**
 * Screenshots of a site's own build (dist/), for the builder to check its work
 * and for reviewers in the merge request.
 *
 * The pages are served straight from dist/ through Playwright's request
 * routing at a made-up origin: no server or port is opened, and every request
 * to anywhere else is blocked (the site's fonts and images are self-hosted).
 * Motion is reduced so scroll-triggered content is visible and frames are stable.
 */

const ORIGIN = 'http://site.factory.invalid';
const MAX_HEIGHT = 2400;

export const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;
export type ViewportName = keyof typeof VIEWPORTS;

export type Screenshot = { route: string; viewport: ViewportName; path: string; label: string };
export type ScreenshotResult = { shots: Screenshot[]; problems: string[] };

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.webmanifest': 'application/manifest+json',
};

/** The file in dist/ for a URL path (Astro's directory format), or null. Never outside dist/. */
export function distFile(distDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = normalize(decoded).replace(/^([/\\])+/, '');
  if (relative.split(/[/\\]/).includes('..')) return null;
  const base = join(distDir, relative);
  if (base !== distDir && !base.startsWith(distDir + sep)) return null;
  for (const candidate of [base, join(base, 'index.html'), `${base}.html`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Up to `max` page routes affected by changes to these files: changed pages, or the home page for shared parts. */
export function routesForChangedFiles(files: string[], max = 3): string[] {
  const routes = new Set<string>();
  let shared = false;
  for (const file of files) {
    const page = file.match(/^src\/pages\/(.+)\.(astro|md|mdx|html)$/);
    if (page) {
      const route = `/${page[1].replace(/(^|\/)index$/, '')}`;
      if (!route.includes('[') && route !== '/404') routes.add(route);
    } else if (/^src\/(components|layouts|styles|data|assets)\//.test(file) || file.startsWith('public/')) {
      shared = true;
    }
  }
  if (shared || routes.size === 0) routes.add('/');
  return [...routes].slice(0, max);
}

/** Where screenshots for a site are kept (next to the factory's other data), cleaning up runs older than a week. */
export function screenshotDir(siteDir: string, now = new Date(), env: Record<string, string | undefined> = process.env): string {
  const siteRoot = join(dirname(keyStorePath(env)), 'screenshots', siteDir.split(/[/\\]/).pop() ?? 'site');
  if (existsSync(siteRoot)) {
    for (const entry of readdirSync(siteRoot)) {
      const path = join(siteRoot, entry);
      if (now.getTime() - statSync(path).mtimeMs > 7 * 24 * 60 * 60 * 1000) rmSync(path, { recursive: true, force: true });
    }
  }
  const dir = join(siteRoot, now.toISOString().replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const slug = (route: string) => route.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'home';

export async function launchBrowser(options: LaunchOptions = {}): Promise<Browser> {
  const { chromium } = await import('playwright');
  try {
    return await chromium.launch({ ...options, headless: true });
  } catch (error) {
    if (/Executable doesn't exist|install/i.test((error as Error).message)) {
      throw new Error('The headless browser isn\'t installed. Run `npx playwright install --only-shell chromium` on the factory machine.');
    }
    throw error;
  }
}

/** Screenshots of each route at desktop and mobile width, from the site's dist/. Run after a successful build. */
export async function screenshotBuiltSite(siteDir: string, routes: string[], outDir: string): Promise<ScreenshotResult> {
  const distDir = join(siteDir, 'dist');
  if (!existsSync(distDir)) throw new Error('The site has no build output (dist/); run the build first.');
  const problems = new Set<string>();
  const shots: Screenshot[] = [];
  const browser = await launchBrowser();
  try {
    for (const [viewport, size] of Object.entries(VIEWPORTS) as [ViewportName, (typeof VIEWPORTS)[ViewportName]][]) {
      const context = await browser.newContext({ viewport: size, reducedMotion: 'reduce', serviceWorkers: 'block', deviceScaleFactor: 1 });
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) {
          problems.add(`Requests something outside the site: ${url.origin}${url.pathname}`.slice(0, 200));
          return route.abort('blockedbyclient');
        }
        const file = distFile(distDir, url.pathname);
        if (!file) {
          problems.add(`Missing file: ${url.pathname}`);
          return route.fulfill({ status: 404, body: 'Not found' });
        }
        return route.fulfill({ status: 200, body: readFileSync(file), contentType: CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream' });
      });
      const page = await context.newPage();
      page.on('pageerror', error => problems.add(`Script error: ${error.message}`.slice(0, 200)));
      page.on('console', message => {
        if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) problems.add(`Console error: ${message.text()}`.slice(0, 200));
      });
      for (const route of routes) {
        const response = await page.goto(`${ORIGIN}${route}`, { waitUntil: 'load', timeout: 20_000 });
        if (!response || response.status() >= 400) {
          problems.add(`Page ${route} doesn't exist in the build.`);
          continue;
        }
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const { height, overflow } = await page.evaluate(() => ({
          height: document.documentElement.scrollHeight,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        }));
        if (viewport === 'mobile' && overflow > 1) problems.add(`Page ${route} scrolls sideways on mobile (${overflow}px too wide).`);
        const path = join(outDir, `${slug(route)}-${viewport}.png`);
        await page.screenshot({ path, fullPage: true, animations: 'disabled', clip: { x: 0, y: 0, width: size.width, height: Math.min(height, MAX_HEIGHT) } });
        shots.push({ route, viewport, path, label: `${route} at ${viewport} width (${size.width}px)${height > MAX_HEIGHT ? `, top ${MAX_HEIGHT}px of ${height}px` : ''}` });
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return { shots, problems: [...problems].slice(0, 15) };
}
