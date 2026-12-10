import { z } from 'zod';

// `src/styles/tokens.json` in each site repo. scripts/tokens.mjs turns each
// group into Tailwind theme variables (color.primary -> --color-primary), so
// names and values must stay safe to write into CSS.
const TokenNameSchema = z.string().regex(/^[a-z0-9-]+$/, 'lowercase letters, digits and dashes');
const TokenValueSchema = z.string().min(1).refine(value => !/[;{}]/.test(value), 'must not contain ";", "{" or "}"');
const TokenGroupSchema = z.record(TokenNameSchema, TokenValueSchema);

/** Token names the template's layout and components rely on. */
export const REQUIRED_COLOR_TOKENS = [
  'primary',
  'primary-foreground',
  'background',
  'foreground',
  'muted',
  'muted-foreground',
  'border',
] as const;

export const DesignTokensSchema = z
  .object({
    color: TokenGroupSchema,
    font: TokenGroupSchema.refine(fonts => 'heading' in fonts && 'body' in fonts, 'font.heading and font.body are required'),
    radius: TokenGroupSchema,
  })
  .strict()
  .superRefine((tokens, ctx) => {
    for (const name of REQUIRED_COLOR_TOKENS) {
      if (!(name in tokens.color)) {
        ctx.addIssue({ code: 'custom', message: `color.${name} is required`, path: ['color', name] });
      }
    }
  });

export type DesignTokens = z.infer<typeof DesignTokensSchema>;
