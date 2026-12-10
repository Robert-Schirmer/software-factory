import { z } from 'zod';

/**
 * Site slug. Names the GitLab-side state and the AWS stack (`sf-site-<slug>`),
 * so it must stay valid as a CloudFormation stack name. Must match the check
 * in templates/astro-site/infra/app.ts.
 */
export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/, 'lowercase letters, digits and dashes; 1-42 chars; no leading or trailing dash');

export const GitShaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'full 40-character git commit SHA');

export const FigmaLinkSchema = z.object({
  fileKey: z.string().min(1),
  fileUrl: z.url(),
});

/** `.factory/site.json` in each site repo. */
export const SiteStateSchema = z.object({
  slug: SlugSchema,
  name: z.string().min(1),
  /** What the design comes from: a chat brief, a linked Figma file, or both. */
  designSource: z.enum(['brief', 'figma', 'both']),
  /** Deployed site URL, once known (from the GitLab production environment). */
  siteUrl: z.url().nullable(),
  figma: FigmaLinkSchema.nullable(),
  /** Last commit on main the factory produced or reconciled; newer commits came from outside the factory. */
  lastReconciledSha: GitShaSchema.nullable(),
}).refine(
  state => (state.designSource === 'brief') === (state.figma === null),
  { message: 'figma must be set exactly when designSource is "figma" or "both"', path: ['figma'] },
);

export type SiteState = z.infer<typeof SiteStateSchema>;

/** `src/data/site.json`: site name, description, navigation and footer text used by the layout. */
export const SiteDataSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1).max(300),
  nav: z
    .array(
      z.object({
        label: z.string().min(1),
        href: z.string().regex(/^(\/|#|https:\/\/|mailto:|tel:)/, 'internal path, #anchor, https, mailto or tel link'),
      }),
    )
    .min(1),
  footer: z.string(),
});

export type SiteData = z.infer<typeof SiteDataSchema>;
