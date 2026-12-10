import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { SitePlan } from '../schemas';

/**
 * Rebuilds `.factory/site-plan.json` from the files in the work copy, so it
 * matches the code after factory or developer changes. Keeps known titles,
 * sections and Figma links for pages and components that still exist.
 */
export function reconcileSitePlan(siteDir: string, previous: SitePlan | null): SitePlan {
  const pagesDir = join(siteDir, 'src/pages');
  const componentsDir = join(siteDir, 'src/components');
  const pageFiles = listAstro(pagesDir).filter(file => !/\[|\]/.test(file) && !/^404\.astro$/.test(relative(pagesDir, file)));
  const previousPages = new Map(previous?.pages.map(page => [page.file, page]));
  const previousComponents = new Map(previous?.components.map(component => [component.file, component]));

  const pages = pageFiles.map(file => {
    const rel = relative(siteDir, file);
    const route = fileToRoute(relative(pagesDir, file));
    const known = previousPages.get(rel);
    return known
      ? { ...known, route }
      : { route, file: rel, title: extractTitle(readFileSync(file, 'utf8')) ?? titleFromRoute(route), sections: [] };
  });

  const components = listAstro(componentsDir)
    .map(file => relative(siteDir, file))
    .filter(rel => /^src\/components\/([A-Z][A-Za-z0-9]*)\.astro$/.test(rel))
    .map(rel => previousComponents.get(rel) ?? { name: rel.replace(/^src\/components\/|\.astro$/g, ''), file: rel });

  return { pages: pages.sort((a, b) => a.route.localeCompare(b.route)), components };
}

function listAstro(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.astro'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
}

export function fileToRoute(pagePath: string): string {
  const withoutExt = pagePath.replace(/\.astro$/, '').replace(/(^|\/)index$/, '');
  return withoutExt ? `/${withoutExt}/` : '/';
}

function extractTitle(source: string): string | null {
  return source.match(/<BaseLayout[^>]*\stitle=["']([^"']+)["']/)?.[1] ?? null;
}

function titleFromRoute(route: string): string {
  const last = route.split('/').filter(Boolean).pop();
  return last ? last.replace(/-/g, ' ').replace(/^\w/, c => c.toUpperCase()) : 'Home';
}
