import { z } from 'zod';
import { FigmaNodeIdSchema } from './design-spec';

/** Site route such as "/" or "/about/". */
export const RouteSchema = z
  .string()
  .regex(/^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*\/?)?$/, 'route such as "/", "/about" or "/services/design/"');

export const PlannedPageSchema = z.object({
  route: RouteSchema,
  file: z.string().regex(/^src\/pages\/.+\.astro$/, 'path under src/pages/ ending in .astro'),
  title: z.string().min(1),
  /** Ordered section names, e.g. ["hero", "features", "call-to-action"]. */
  sections: z.array(z.string().min(1)),
  /** Figma frames this page is built from, when Figma is used. */
  figmaFrameIds: z.array(FigmaNodeIdSchema).optional(),
});

export const PlannedComponentSchema = z.object({
  name: z.string().regex(/^[A-Z][A-Za-z0-9]*$/, 'PascalCase component name'),
  file: z.string().regex(/^src\/components\/.+\.astro$/, 'path under src/components/ ending in .astro'),
  figmaComponentId: FigmaNodeIdSchema.optional(),
});

/** `.factory/site-plan.json`: pages and components, and where they come from in Figma. */
export const SitePlanSchema = z
  .object({
    pages: z.array(PlannedPageSchema).min(1),
    components: z.array(PlannedComponentSchema),
  })
  .superRefine((plan, ctx) => {
    const routes = new Set<string>();
    plan.pages.forEach((page, index) => {
      if (routes.has(page.route)) {
        ctx.addIssue({ code: 'custom', message: `duplicate route ${page.route}`, path: ['pages', index, 'route'] });
      }
      routes.add(page.route);
    });
    if (!routes.has('/')) ctx.addIssue({ code: 'custom', message: 'a home page with route "/" is required', path: ['pages'] });
  });

export type SitePlan = z.infer<typeof SitePlanSchema>;
