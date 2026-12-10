import { cpSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Local build artifacts in the template folder that must never be copied into a site repo. */
const EXCLUDED = new Set(['node_modules', 'dist', '.astro', 'cdk.out', 'cdk-outputs.json', 'deploy.env', '.DS_Store']);
const EXCLUDED_FILES = new Set(['src/styles/tokens.css']);

/** Copies the site template into a work copy, skipping build artifacts. Existing files are overwritten. */
export function copyTemplate(from: string, to: string): string[] {
  const copied: string[] = [];
  cpSync(from, to, {
    recursive: true,
    filter: source => {
      const rel = relative(from, source);
      if (!rel) return true;
      if (rel.split('/').some(part => EXCLUDED.has(part)) || EXCLUDED_FILES.has(rel)) return false;
      return true;
    },
  });
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(to, path);
      if (entry.name === '.git' || EXCLUDED.has(entry.name)) continue;
      if (entry.isDirectory()) walk(path);
      else copied.push(rel);
    }
  };
  walk(to);
  return copied.sort();
}
