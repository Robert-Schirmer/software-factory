import { z } from 'zod';

/**
 * Files that control infrastructure and deployment in a site repo. Agents must not
 * change them during content or design changes. Must match "Protected files" in
 * templates/astro-site/AGENTS.md.
 */
export const PROTECTED_PATHS = [
  'infra/',
  'cdk.json',
  'scripts/deploy.sh',
  '.gitlab-ci.yml',
  'astro.config.mjs',
  // Dependencies are installed outside the agent sandbox, with network.
  'package.json',
  'package-lock.json',
] as const;

export function isProtectedPath(path: string): boolean {
  const normalized = path.replace(/^\.\//, '');
  return PROTECTED_PATHS.some(protectedPath =>
    protectedPath.endsWith('/') ? normalized.startsWith(protectedPath) : normalized === protectedPath,
  );
}

export const FileChangeSchema = z.object({
  path: z
    .string()
    .min(1)
    .refine(path => !path.startsWith('/') && !path.split('/').includes('..'), 'relative path inside the repo'),
  action: z.enum(['create', 'modify', 'delete']),
  reason: z.string().min(1),
});

/** npm package names only (no versions, URLs, git or file specs), so the factory installs registry packages. */
export const NPM_PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** A library the change adds. The factory installs it (outside the builder's sandbox) before the builder runs. */
export const DependencySchema = z.object({
  name: z.string().max(214).regex(NPM_PACKAGE_NAME, 'must be an npm package name without a version, e.g. "gsap" or "@splidejs/splide"'),
  reason: z.string().min(1),
});
export type Dependency = z.infer<typeof DependencySchema>;

/**
 * Scoped plan for one change, shown to the user for approval before the builder
 * runs, and included in the merge request description.
 */
export const ChangePlanSchema = z
  .object({
    summary: z.string().min(1),
    /** What visitors will notice, in plain language (no file paths or code). Shown first to the user and in the MR. */
    highlights: z.array(z.string().min(1)).default([]),
    /** Where the change came from. */
    source: z.enum(['request', 'figma', 'review', 'revert']),
    files: z.array(FileChangeSchema).min(1),
    /** Routes affected, for screenshots and visual checks. */
    pagesAffected: z.array(z.string()),
    /** True when the plan changes infrastructure or deploy files; the MR gets the `infrastructure` label. */
    touchesProtectedFiles: z.boolean(),
    /** Libraries to add. The factory installs them and updates package.json and package-lock.json; that isn't an infrastructure change. */
    dependencies: z.array(DependencySchema).max(3).default([]),
    /** Screenshot the affected pages and let the builder fix what looks broken: only for large visual changes or when asked. */
    visualCheck: z.boolean().default(false),
  })
  .superRefine((plan, ctx) => {
    const protectedFiles = plan.files.filter(file => isProtectedPath(file.path));
    if (protectedFiles.length > 0 && !plan.touchesProtectedFiles) {
      ctx.addIssue({
        code: 'custom',
        message: `touchesProtectedFiles must be true when changing ${protectedFiles.map(file => file.path).join(', ')}`,
        path: ['touchesProtectedFiles'],
      });
    }
  });

export type ChangePlan = z.infer<typeof ChangePlanSchema>;
