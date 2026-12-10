// @ts-check
import { readFileSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';

// The deployed site URL is recorded in .factory/site.json once known.
// Canonical URLs and the sitemap are only generated when it's set.
const siteState = JSON.parse(readFileSync(new URL('./.factory/site.json', import.meta.url), 'utf8'));
const site = siteState.siteUrl || undefined;

export default defineConfig({
  site,
  // Static output only: these sites have no server or persistence.
  output: 'static',
  // /about/ -> /about/index.html, which S3 website hosting serves directly.
  build: { format: 'directory' },
  trailingSlash: 'ignore',
  integrations: site ? [sitemap()] : [],
  vite: {
    plugins: [tailwindcss()],
  },
});
