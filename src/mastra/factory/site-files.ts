import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import {
  type DesignTokens,
  DesignTokensSchema,
  type SiteData,
  SiteDataSchema,
  type SitePlan,
  SitePlanSchema,
  type SiteState,
  SiteStateSchema,
} from '../schemas';

/** Paths of the files the factory reads and writes in a site repo. */
export const SITE_FILES = {
  state: '.factory/site.json',
  brief: '.factory/brief.md',
  plan: '.factory/site-plan.json',
  tokens: 'src/styles/tokens.json',
  data: 'src/data/site.json',
  agents: 'AGENTS.md',
} as const;

function readJson<T>(dir: string, path: string, schema: z.ZodType<T>): T {
  const full = join(dir, path);
  if (!existsSync(full)) throw new Error(`${path} is missing`);
  const parsed = schema.safeParse(JSON.parse(readFileSync(full, 'utf8')));
  if (!parsed.success) throw new Error(`${path} is invalid: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return parsed.data;
}

function writeJson<T>(dir: string, path: string, schema: z.ZodType<T>, value: T): void {
  const validated = schema.parse(value);
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${JSON.stringify(validated, null, 2)}\n`);
}

export const readSiteState = (dir: string): SiteState => readJson(dir, SITE_FILES.state, SiteStateSchema);
export const writeSiteState = (dir: string, state: SiteState) => writeJson(dir, SITE_FILES.state, SiteStateSchema, state);
export const readSitePlan = (dir: string): SitePlan => readJson(dir, SITE_FILES.plan, SitePlanSchema);
export const writeSitePlan = (dir: string, plan: SitePlan) => writeJson(dir, SITE_FILES.plan, SitePlanSchema, plan);
export const writeTokens = (dir: string, tokens: DesignTokens) => writeJson(dir, SITE_FILES.tokens, DesignTokensSchema, tokens);
export const writeSiteData = (dir: string, data: SiteData) => writeJson(dir, SITE_FILES.data, SiteDataSchema, data);

export function readText(dir: string, path: string): string | null {
  const full = join(dir, path);
  return existsSync(full) ? readFileSync(full, 'utf8') : null;
}

export function writeBrief(dir: string, brief: string): void {
  writeFileSync(join(dir, SITE_FILES.brief), brief.endsWith('\n') ? brief : `${brief}\n`);
}
