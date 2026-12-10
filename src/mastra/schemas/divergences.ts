import { z } from 'zod';
import { FigmaNodeIdSchema } from './design-spec';

/**
 * `.factory/divergences.json`: places where the site intentionally differs from
 * Figma. The discrepancy check doesn't raise these again unless the Figma node
 * changes after `figmaVersion`.
 */
export const DivergenceSchema = z.object({
  nodeId: FigmaNodeIdSchema,
  frameId: FigmaNodeIdSchema.optional(),
  description: z.string().min(1),
  /** Figma version at the time the user marked it intentional. */
  figmaVersion: z.string().min(1),
  recordedAt: z.iso.datetime(),
});

export const DivergencesSchema = z.array(DivergenceSchema);

export type Divergence = z.infer<typeof DivergenceSchema>;
