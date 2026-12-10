import { z } from 'zod';
import {
  ChangePlanSchema,
  type Dependency,
  DependencySchema,
  type ChangePlan,
  type DesignTokens,
  DesignTokensSchema,
  REQUIRED_COLOR_TOKENS,
  type SiteData,
  SiteDataSchema,
  type SitePlan,
  SitePlanSchema,
  isProtectedPath,
} from '../schemas';

/**
 * Output formats for the site-planner agent. They're deliberately flat (no
 * records with key patterns, no refinements) so they convert cleanly to the
 * model's structured-output format. Code converts them to the strict schemas
 * and validates; validation errors go back to the planner for another attempt.
 */

const DEPENDENCIES_OUTPUT = z
  .array(
    z.object({
      name: z.string().describe('npm package name without a version, e.g. "gsap"'),
      reason: z.string().describe('At most 12 plain words, e.g. "Scroll-triggered animations on the home page"'),
    }),
  )
  .describe('npm libraries to add (at most 3), when one does the job clearly better than hand-written code. Usually empty.');

export const BlueprintOutputSchema = z.object({
  brief: z.string().describe('Design brief in Markdown: purpose, audience, brand, tone, content notes'),
  site: z.object({
    name: z.string(),
    description: z.string().describe('One or two sentences, max 300 characters, used for SEO'),
    nav: z.array(z.object({ label: z.string(), href: z.string().describe('Route such as "/" or "/about/"') })),
    footer: z.string(),
  }),
  colors: z
    .array(z.object({ name: z.string().describe('lowercase-dashed token name'), value: z.string().describe('CSS color, e.g. #1d4ed8') }))
    .describe(`Must include: ${REQUIRED_COLOR_TOKENS.join(', ')}. May add more, e.g. accent.`),
  fonts: z.object({
    heading: z.string().describe("CSS font-family stack. With a design: its font first, e.g. \"'Lora', Georgia, serif\". Without: system fonts only"),
    body: z.string().describe("CSS font-family stack. With a design: its font first, e.g. \"'Inter', system-ui, sans-serif\". Without: system fonts only"),
  }),
  radius: z.object({ sm: z.string(), md: z.string(), lg: z.string() }),
  pages: z.array(
    z.object({
      route: z.string().describe('"/" for home, otherwise "/<slug>/"'),
      title: z.string(),
      designPage: z
        .string()
        .optional()
        .describe('With a Figma design: the design page this page follows, exactly as named in the outline headings (e.g. "E&N_2027" from "#### E&N_2027 (desktop)"). Leave out without a design.'),
      sections: z.array(z.string()).describe('Ordered section names, e.g. hero, services, testimonials, contact'),
      content: z.string().describe('What each section says: headings, copy, calls to action, in enough detail to build from'),
    }),
  ),
  dependencies: DEPENDENCIES_OUTPUT,
});

export type BlueprintOutput = z.infer<typeof BlueprintOutputSchema>;

export type Blueprint = {
  brief: string;
  siteData: SiteData;
  tokens: DesignTokens;
  plan: SitePlan;
  pageContent: { route: string; file: string; title: string; content: string; designPage?: string }[];
  dependencies: Dependency[];
};

export function routeToFile(route: string): string {
  const trimmed = route.replace(/^\/|\/$/g, '');
  return trimmed ? `src/pages/${trimmed}.astro` : 'src/pages/index.astro';
}

function normalizeRoute(route: string): string {
  const trimmed = route.trim().replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}/` : '/';
}

/** "/services" -> "/services/", "/#care" -> "/#care", "/about#team" -> "/about/#team". */
function normalizeHref(href: string): string {
  const [path, hash] = href.split('#', 2);
  return `${normalizeRoute(path)}${hash !== undefined ? `#${hash}` : ''}`;
}

const TEMPLATE_COMPONENTS = [
  { name: 'Header', file: 'src/components/Header.astro' },
  { name: 'Footer', file: 'src/components/Footer.astro' },
  { name: 'Section', file: 'src/components/Section.astro' },
  { name: 'Button', file: 'src/components/Button.astro' },
];

/** Converts and validates planner output. Throws with all problems listed, for the retry prompt. */
export function toBlueprint(output: BlueprintOutput): Blueprint {
  const pages = output.pages.map(page => {
    const route = normalizeRoute(page.route);
    return { route, file: routeToFile(route), title: page.title, sections: page.sections, content: page.content, designPage: page.designPage?.trim() || undefined };
  });
  const problems: string[] = [];
  const check = <T>(label: string, schema: z.ZodType<T>, value: unknown): T | undefined => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) problems.push(`${label}${issue.path.length ? `.${issue.path.join('.')}` : ''}: ${issue.message}`);
      return undefined;
    }
    return parsed.data;
  };

  const siteData = check('site', SiteDataSchema, {
    ...output.site,
    nav: output.site.nav.map(item => ({ label: item.label, href: item.href.startsWith('/') ? normalizeHref(item.href) : item.href })),
  });
  const tokens = check('tokens', DesignTokensSchema, {
    color: Object.fromEntries(output.colors.map(color => [color.name, color.value])),
    font: output.fonts,
    radius: output.radius,
  });
  const plan = check('pages', SitePlanSchema, {
    pages: pages.map(({ content: _content, designPage: _designPage, ...page }) => page),
    components: TEMPLATE_COMPONENTS,
  });

  if (siteData && plan) {
    const routes = new Set(plan.pages.map(page => page.route));
    for (const item of siteData.nav) {
      const path = item.href.split('#')[0];
      if (item.href.startsWith('/') && !routes.has(path)) problems.push(`site.nav: "${item.href}" is not one of the planned pages`);
    }
  }
  const dependencies = check('dependencies', z.array(DependencySchema).max(3), output.dependencies ?? []);

  if (problems.length || !siteData || !tokens || !plan || !dependencies) {
    throw new Error(`The site blueprint is invalid:\n- ${problems.join('\n- ')}`);
  }
  return {
    brief: output.brief,
    siteData,
    tokens,
    plan,
    pageContent: pages.map(({ route, file, title, content, designPage }) => ({ route, file, title, content, ...(designPage ? { designPage } : {}) })),
    dependencies,
  };
}

/** Change plan as the planner returns it; `toChangePlan` adds the protected-files check. */
export const ChangePlanOutputSchema = z.object({
  summary: z
    .string()
    .describe('One short sentence in plain language, e.g. "Add an FAQ page with three common questions". Used as the merge request title.'),
  highlights: z
    .array(z.string())
    .describe(
      '2 to 5 short bullets, in plain language, about what visitors will notice. No file paths, code, class names or HTML element names.',
    ),
  files: z
    .array(
      z.object({
        path: z.string().describe('Repo-relative path'),
        action: z.enum(['create', 'modify', 'delete']),
        reason: z.string().describe('At most 12 words, plain language, e.g. "New FAQ page" or "Add FAQ to the navigation"'),
      }),
    )
    .describe('Only files that will actually change. Never .factory/ files.'),
  pagesAffected: z.array(z.string()).describe('Routes whose output changes, e.g. ["/", "/faq/"]'),
  touchesProtectedFiles: z.boolean().describe('True only when changing infrastructure, hosting or deployment files. Adding dependencies does not count.'),
  dependencies: DEPENDENCIES_OUTPUT,
  visualCheck: z
    .boolean()
    .describe(
      'True only for large visual changes (a new page, a redesigned or new section, a layout or design-token overhaul, new animations) or when the person asked to check how it looks. False for small changes: text, links, images, colors, spacing tweaks.',
    ),
  outOfScope: z
    .string()
    .nullable()
    .describe('Set only when the request is not something a website can do; explain why. Otherwise null. Server-side features (forms, logins, databases, payments) are in scope as infrastructure changes.'),
});

export type ChangePlanOutput = z.infer<typeof ChangePlanOutputSchema>;

/** Files the factory itself changes when it installs dependencies. */
const DEPENDENCY_FILES = new Set(['package.json', 'package-lock.json']);

export function toChangePlan(output: ChangePlanOutput): ChangePlan {
  const dependencies = output.dependencies ?? [];
  const files = output.files.filter(file => {
    const path = file.path.replace(/^\.\//, '');
    // The factory maintains .factory/ itself; planners sometimes list it anyway.
    if (path.startsWith('.factory/')) return false;
    // Adding dependencies updates these; the factory does that, not the builder.
    return !(dependencies.length && DEPENDENCY_FILES.has(path));
  });
  const touchesProtected = files.some(file => isProtectedPath(file.path));
  return ChangePlanSchema.parse({
    summary: output.summary,
    highlights: output.highlights,
    source: 'request',
    files,
    pagesAffected: output.pagesAffected,
    // Infrastructure only: dependencies alone don't make a change protected.
    touchesProtectedFiles: output.touchesProtectedFiles && touchesProtected,
    dependencies,
    visualCheck: output.visualCheck,
  });
}

const ACTION_LABELS = { create: 'New', modify: 'Change', delete: 'Remove' } as const;

/** Human-readable change plan for the chat: what changes, pages, files, warnings. */
export function formatChangePlan(
  plan: ChangePlan,
  context: { outsideChanges?: string; openMergeRequest?: { url: string; title: string } | null } = {},
): string {
  const outsideChanges = context.outsideChanges ?? '';
  const target = context.openMergeRequest;
  const lines = [`**${plan.summary}**`, ''];
  if (plan.highlights.length) {
    lines.push('**What changes**', ...plan.highlights.map(item => `- ${item}`), '');
  }
  const everyPage = plan.files.some(file => file.path === 'src/data/site.json' || file.path.startsWith('src/layouts/') || file.path === 'src/styles/tokens.json');
  const pages = plan.pagesAffected.filter(route => route !== '/404' && route !== '/404/');
  lines.push(`**Pages:** ${pages.length ? pages.map(route => `\`${route}\``).join(', ') : 'none'}${everyPage ? ' (navigation, layout or styles change on every page)' : ''}`, '');
  lines.push(`**Files (${plan.files.length})**`, ...plan.files.map(file => `- ${ACTION_LABELS[file.action]} \`${file.path}\`: ${file.reason}`));
  if (plan.visualCheck) lines.push('', '**Visual check:** the changed pages are screenshotted and checked before the merge request is updated.');
  if (plan.dependencies.length) {
    lines.push('', `**New libraries (${plan.dependencies.length})**`, ...plan.dependencies.map(dep => `- \`${dep.name}\`: ${dep.reason}`));
  }
  if (plan.touchesProtectedFiles) {
    lines.push('', '⚠️ **Touches infrastructure or deployment files.** Merging changes how the site is hosted or deployed; review carefully.');
  }
  if (outsideChanges.trim()) {
    lines.push('', '**Changes merged outside the factory** (kept; this change builds on them)', outsideChanges.trim());
  }
  lines.push(
    '',
    target
      ? `This will be added to the open merge request [${target.title}](${target.url}). Reply **yes** to add it, or tell me what to change.`
      : 'Reply **yes** to open a merge request with this change, or tell me what to change.',
  );
  return lines.join('\n');
}
