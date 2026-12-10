import { z } from 'zod';

/**
 * Normalized Figma design, stored as `.factory/design-spec.json`.
 *
 * Everything is keyed by Figma node ID, which stays stable across file versions
 * (as long as designers don't delete and recreate frames). Diffing two specs by
 * node ID gives an exact list of what changed between Figma versions.
 */

/** Figma node IDs look like `1:2`, or `I1:2;3:4` for instances. */
export const FigmaNodeIdSchema = z.string().regex(/^I?\d+:\d+(;\d+:\d+)*$/, 'Figma node ID such as "1:2"');

export const BreakpointSchema = z.enum(['desktop', 'tablet', 'mobile']);
export type Breakpoint = z.infer<typeof BreakpointSchema>;

export const DesignNodeSchema = z.object({
  id: FigmaNodeIdSchema,
  parentId: FigmaNodeIdSchema.nullable(),
  /** Figma node type, e.g. FRAME, TEXT, INSTANCE, RECTANGLE. */
  type: z.string(),
  name: z.string(),
  /** Text content, for TEXT nodes. */
  text: z.string().optional(),
  /** Component the node is an instance of, for INSTANCE nodes. */
  componentId: FigmaNodeIdSchema.optional(),
  /** Exported asset path in the site repo, for images and icons. */
  asset: z.string().optional(),
  /** Simplified style: only what's needed to build and diff (fills as token names or hex, typography). */
  style: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

export const DesignFrameSchema = z.object({
  id: FigmaNodeIdSchema,
  /** Frame name as in Figma, e.g. "Home / Desktop". */
  name: z.string(),
  /** Site page this frame belongs to, from the frame name ("Home"). */
  page: z.string(),
  breakpoint: BreakpointSchema,
  width: z.number().positive(),
  height: z.number().positive(),
  /** Rendered PNG of the frame, path in the factory's work directory, for visual comparison. */
  render: z.string().optional(),
  /** All nodes inside the frame, keyed by node ID. */
  nodes: z.record(FigmaNodeIdSchema, DesignNodeSchema),
});

export const DesignComponentSchema = z.object({
  id: FigmaNodeIdSchema,
  name: z.string(),
  description: z.string().optional(),
});

/** A solid color used in the design, with how it's used (planners map these to tokens). */
export const PaletteEntrySchema = z.object({
  hex: z.string().regex(/^#[0-9a-f]{6}$/),
  textUses: z.number().int().nonnegative(),
  fillUses: z.number().int().nonnegative(),
});

/** A text style used in the design. */
export const TypographyEntrySchema = z.object({
  family: z.string(),
  weight: z.number(),
  size: z.number(),
  uses: z.number().int().positive(),
});

export const DesignSpecSchema = z.object({
  fileKey: z.string().min(1),
  fileName: z.string(),
  /** Figma version ID the spec was extracted from. */
  version: z.string().min(1),
  lastModified: z.iso.datetime({ offset: true }),
  palette: z.array(PaletteEntrySchema),
  typography: z.array(TypographyEntrySchema),
  frames: z.record(FigmaNodeIdSchema, DesignFrameSchema),
  components: z.record(FigmaNodeIdSchema, DesignComponentSchema),
});

export type DesignNode = z.infer<typeof DesignNodeSchema>;
export type DesignFrame = z.infer<typeof DesignFrameSchema>;
export type DesignSpec = z.infer<typeof DesignSpecSchema>;

/** `.factory/figma-version.json`: the Figma version the site was last built or synced from. */
export const FigmaVersionSchema = z.object({ version: z.string().min(1), lastModified: z.string(), syncedAt: z.string() });
export type FigmaVersion = z.infer<typeof FigmaVersionSchema>;

const BREAKPOINT_ALIASES: Record<string, Breakpoint> = {
  desktop: 'desktop',
  web: 'desktop',
  tablet: 'tablet',
  mobile: 'mobile',
  phone: 'mobile',
};

/**
 * Parses a top-level frame name following the convention `<Page> / <Breakpoint>`,
 * e.g. "Home / Desktop" or "Pricing / Mobile". Returns null when the name doesn't
 * follow the convention, so the frame can be reported instead of guessed.
 */
export function parseFrameName(name: string): { page: string; breakpoint: Breakpoint } | null {
  const parts = name.split('/').map(part => part.trim());
  if (parts.length !== 2 || !parts[0]) return null;
  const breakpoint = BREAKPOINT_ALIASES[parts[1].toLowerCase()];
  return breakpoint ? { page: parts[0], breakpoint } : null;
}
