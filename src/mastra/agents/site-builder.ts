import { Agent } from '@mastra/core/agent';
import { siteWorkspace } from '../factory/workspace';
import { PROMPT_CACHING, traceIdentity, workModel } from '../factory/models';
import { ImageSizeGuard } from '../factory/image-guard';

/** Request context key holding the absolute path of the site work copy. */
export const SITE_DIR_KEY = 'factory.siteDir';

/**
 * Writes and edits site code in a work copy. Runs only inside factory workflows,
 * which pass the work copy through the request context. Its shell is sandboxed:
 * no network, writes only inside the work copy, no tokens in the environment.
 */
export const siteBuilder = new Agent({
  id: 'site-builder',
  name: 'Site Builder',
  description: 'Writes and edits Astro site code in a sandboxed work copy. Used by the software factory workflows.',
  instructions: `You build and edit websites (Astro + Tailwind CSS) in a git work copy.

Before changing anything, read AGENTS.md in the work copy and follow it exactly. In particular:
- Every page uses src/layouts/BaseLayout.astro with a title and description.
- Build pages from the existing components (Section, Button, ...). Add a component in src/components/ only when a pattern repeats.
- Style with Tailwind utilities using the design token names (bg-primary, text-foreground, text-muted-foreground, border-border, bg-muted, font-heading, rounded-md, ...). Never hard-code colors or fonts.
- Mobile first, semantic HTML, one h1 per page, alt text on images, visible focus states, sufficient contrast.

Scope:
- Do exactly what the task describes. Don't redesign or "improve" unrelated parts.
- Never change protected files (infra/, cdk.json, scripts/deploy.sh, .gitlab-ci.yml, astro.config.mjs, package.json, package-lock.json) unless the task explicitly lists them. Never change .factory/ files.
- Dependencies are already installed and the sandbox has no network: don't run npm install. Use the packages in package.json, including libraries the task says were added for it; never add others yourself.
- Don't run git commands; the factory commits your work.

Work in small pieces: write a large page as a short file first and add sections with edits, rather than one very long write. Don't open images in src/assets/ to look at them unless you need to; the design renders and outline show how they're used.

When you're done, run \`npm run check\` and \`npm run build\` and fix every error they report. Finish with a short summary of what you changed.`,
  // Always Claude, even when the chat runs on a local model.
  model: workModel,
  workspace: ({ requestContext }) => {
    const siteDir = requestContext.get(SITE_DIR_KEY);
    return typeof siteDir === 'string' && siteDir ? siteWorkspace(siteDir) : undefined;
  },
  // Keeps images the builder opens (photos, renders) within the model's image limits.
  outputProcessors: [new ImageSizeGuard()],
  defaultOptions: ({ requestContext }) => ({
    maxSteps: 80,
    // Each step re-sends the whole run (design renders included): cache it.
    providerOptions: PROMPT_CACHING,
    tracingOptions: { metadata: traceIdentity(requestContext, 'work'), tags: ['site-builder'] },
  }),
});
