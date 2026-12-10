import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mastra } from '@mastra/core/mastra';
import type { RequestContext } from '@mastra/core/request-context';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { type Blueprint, BlueprintOutputSchema, toBlueprint } from '../factory/blueprint';
import { SHARED_UI_PAGE, extractDesign, figmaTarget, summarizeDesign, writeDesignFiles } from '../factory/figma-extract';
import { fontRequestsFromTypography, selfHostFonts } from '../factory/fonts';
import {
  branchName,
  checksLine,
  commitWork,
  messageWithImages,
  openWorkCopy,
  prepareWorkCopy,
  publishMergeRequest,
  revertUnapprovedProtectedChanges,
  addPlannedDependencies,
  dependenciesPromptSection,
  rendersForPages,
  runBuilder,
  startBranch,
  verifyWithFixes,
  screenshotsMarkdown,
  visualCheck,
  VisualCheckSchema,
  visualNotes,
} from '../factory/pipeline';
import { requireAnthropicKey } from '../factory/models';
import { readText, writeBrief, writeSiteData, writeSitePlan, writeSiteState, writeTokens } from '../factory/site-files';
import { copyTemplate } from '../factory/template';
import { templateDir } from '../factory/workdir';
import { figmaClientFor, parseFigmaUrl } from '../integrations/figma';
import { DependencySchema, SlugSchema } from '../schemas';

const InputSchema = z.object({
  projectPath: z.string().describe('GitLab project path, e.g. "factory-sites/acme-dental". The project must already exist (created by a human).'),
  slug: SlugSchema.describe('Site slug: lowercase letters, digits and dashes. Names the AWS stack; never changes later.'),
  siteName: z.string().min(1),
  requirements: z
    .string()
    .min(20)
    .describe(
      'Everything agreed in the chat: purpose, audience, pages and what each says, brand, tone, contact details, and decisions about anything the Figma design leaves open. This is the approved plan.',
    ),
  figmaUrl: z
    .string()
    .optional()
    .describe('Figma file, page, section or frame URL to build the site from, if the user has a design. With several links, use figmaUrls.'),
  figmaUrls: z
    .array(z.string())
    .max(12)
    .optional()
    .describe('Every Figma frame, section or page link the user gave for the design (same file), e.g. each page at desktop, tablet and mobile'),
});

const OutputSchema = z.object({
  mergeRequestUrl: z.string(),
  branch: z.string(),
  pages: z.array(z.object({ route: z.string(), title: z.string() })),
  checks: z.string(),
  notes: z.array(z.string()),
});

const BREAKPOINT_ORDER = ['desktop', 'tablet', 'mobile'];

/** A render; `page` is the design page it belongs to (section renders). */
const ImageRefSchema = z.object({ label: z.string(), path: z.string(), page: z.string().optional() });

/** What the design step found, passed to the planner and builder. */
const DesignSchema = z
  .object({
    fileKey: z.string(),
    fileUrl: z.string(),
    outline: z.string(),
    summary: z.string(),
    frameRenders: z.array(ImageRefSchema),
    sectionRenders: z.array(ImageRefSchema),
    assets: z.array(z.object({ name: z.string(), path: z.string() })),
    typography: z.array(z.object({ family: z.string(), weight: z.number(), size: z.number(), uses: z.number() })),
    palette: z.array(z.object({ hex: z.string(), textUses: z.number(), fillUses: z.number() })),
  })
  .nullable();

// Context passed between steps.
const ContextSchema = InputSchema.extend({
  projectId: z.number(),
  siteDir: z.string(),
  baseSha: z.string(),
  branch: z.string(),
  notes: z.array(z.string()),
});
const DesignedSchema = ContextSchema.extend({ design: DesignSchema });

const PlannedSchema = DesignedSchema.extend({
  pages: z.array(z.object({ route: z.string(), title: z.string(), file: z.string(), content: z.string(), designPage: z.string().optional() })),
  dependencies: z.array(DependencySchema),
});
const BuiltSchema = PlannedSchema.extend({ builderSummary: z.string() });

function designPromptSection(design: NonNullable<z.infer<typeof DesignSchema>>): string {
  const palette = design.palette.map(entry => `- ${entry.hex}: ${entry.textUses} text uses, ${entry.fillUses} fill uses`).join('\n');
  const typography = design.typography.map(entry => `- ${entry.family} ${entry.weight}, ${entry.size}px (${entry.uses}×)`).join('\n');
  const assets = design.assets.map(asset => `- \`${asset.path}\`: ${asset.name}`).join('\n');
  return `## Figma design (follow it)
${design.summary}

### Colors used
${palette}

### Typography used
${typography}
${assets ? `\n### Images (already in the repo)\n${assets}\n` : ''}
### Outline (sections, layout, text, styles)
${design.outline}`;
}

async function planBlueprint(
  mastra: Mastra,
  requestContext: RequestContext,
  input: { requirements: string; siteName: string; templateExample: string; design: z.infer<typeof DesignSchema> },
): Promise<Blueprint> {
  const planner = mastra.getAgent('sitePlanner');
  const prompt = `Plan a new website named "${input.siteName}".

## Requirements (approved by the user)
${input.requirements}
${input.design ? `\n${designPromptSection(input.design)}\n` : ''}
## Template defaults, for reference
${input.templateExample}`;
  const images = input.design?.frameRenders ?? [];
  let feedback = '';
  for (let attempt = 1; ; attempt++) {
    const result = await planner.generate(messageWithImages(prompt + feedback, images), {
      structuredOutput: { schema: BlueprintOutputSchema },
      requestContext,
    });
    try {
      return toBlueprint(result.object);
    } catch (error) {
      if (attempt >= 2) throw error;
      feedback = `\n\n## Your previous blueprint was rejected; fix these problems\n${(error as Error).message}`;
    }
  }
}

const prepare = createStep({
  id: 'prepare',
  description: 'Check the GitLab project, set up the work copy and copy the site template',
  inputSchema: InputSchema,
  outputSchema: ContextSchema,
  execute: async ({ inputData, requestContext }) => {
    requireAnthropicKey(requestContext);
    const work = await prepareWorkCopy(inputData.projectPath, { forNewSite: true });
    const branch = branchName('create-site');
    await startBranch(work.siteDir, branch);
    copyTemplate(templateDir(), work.siteDir);
    return { ...inputData, projectId: work.project.id, siteDir: work.siteDir, baseSha: work.baseSha, branch, notes: [] };
  },
});

const design = createStep({
  id: 'design',
  description: 'If a Figma link was given: extract the design, render its frames and download its images',
  inputSchema: ContextSchema,
  outputSchema: DesignedSchema,
  execute: async ({ inputData, requestContext }) => {
    const urls = [...new Set([...(inputData.figmaUrls ?? []), ...(inputData.figmaUrl ? [inputData.figmaUrl] : [])])];
    if (urls.length === 0) return { ...inputData, design: null };
    const links = urls.map(url => {
      const parsed = parseFigmaUrl(url);
      if (!parsed) throw new Error(`"${url}" isn't a Figma file URL.`);
      return parsed;
    });
    const target = figmaTarget(links);

    const renderDir = join(tmpdir(), 'software-factory-renders', `${inputData.slug}-${Date.now()}`);
    const extracted = await extractDesign(figmaClientFor(requestContext), target, { renderDir, siteDir: inputData.siteDir });
    writeDesignFiles(inputData.siteDir, extracted);

    return {
      ...inputData,
      notes: [...inputData.notes, ...extracted.warnings],
      design: {
        fileKey: target.fileKey,
        fileUrl: urls.length === 1 ? urls[0] : `https://www.figma.com/design/${target.fileKey}`,
        outline: extracted.frames.map(frame => `#### ${frame.page} (${frame.breakpoint})\n${frame.outline}`).join('\n\n'),
        summary: summarizeDesign(extracted),
        frameRenders: extracted.frames.flatMap(frame => (frame.render ? [{ label: `${frame.page} (${frame.breakpoint}), full frame`, path: frame.render }] : [])),
        // Desktop first: if there are more renders than the model takes, the smaller breakpoints are left out (their outlines stay).
        sectionRenders: [...extracted.frames]
          .sort((a, b) => BREAKPOINT_ORDER.indexOf(a.breakpoint) - BREAKPOINT_ORDER.indexOf(b.breakpoint))
          .flatMap(frame =>
            frame.sections.flatMap(section =>
              section.render ? [{ label: `${frame.page} (${frame.breakpoint}): ${section.name}`, path: section.render, page: frame.page }] : [],
            ),
          ),
        assets: extracted.assets.map(asset => ({ name: asset.name, path: asset.path })),
        typography: extracted.spec.typography,
        palette: extracted.spec.palette,
      },
    };
  },
});

const plan = createStep({
  id: 'plan',
  description: 'Plan pages, content, design tokens and navigation from the requirements (and design)',
  inputSchema: DesignedSchema,
  outputSchema: PlannedSchema,
  execute: async ({ inputData, mastra, requestContext }) => {
    const { siteDir } = inputData;
    const example = ['src/styles/tokens.json', 'src/data/site.json']
      .map(path => `### ${path}\n\`\`\`json\n${readText(siteDir, path)}\n\`\`\``)
      .join('\n\n');
    const blueprint = await planBlueprint(mastra, requestContext, {
      requirements: inputData.requirements,
      siteName: inputData.siteName,
      templateExample: example,
      design: inputData.design,
    });

    writeTokens(siteDir, blueprint.tokens);
    writeSiteData(siteDir, blueprint.siteData);
    writeSitePlan(siteDir, blueprint.plan);
    writeBrief(siteDir, blueprint.brief);
    writeSiteState(siteDir, {
      slug: inputData.slug,
      name: inputData.siteName,
      designSource: inputData.design ? 'figma' : 'brief',
      siteUrl: null,
      figma: inputData.design ? { fileKey: inputData.design.fileKey, fileUrl: inputData.design.fileUrl } : null,
      lastReconciledSha: inputData.baseSha,
    });

    const notes = [...inputData.notes];
    if (inputData.design) {
      // Self-host the design's fonts that the tokens actually use.
      const stacks = `${blueprint.tokens.font.heading},${blueprint.tokens.font.body}`.toLowerCase();
      const requests = fontRequestsFromTypography(inputData.design.typography).filter(request => stacks.includes(request.family.toLowerCase()));
      const fonts = await selfHostFonts(siteDir, requests);
      if (fonts.missing.length) notes.push(`Not on Google Fonts, so not self-hosted (fallback fonts are used): ${fonts.missing.join(', ')}`);
    }

    await commitWork(siteDir, `Add site template and design for ${inputData.siteName}`);
    await addPlannedDependencies(siteDir, blueprint.dependencies);
    return { ...inputData, notes, pages: blueprint.pageContent, dependencies: blueprint.dependencies };
  },
});

const build = createStep({
  id: 'build',
  description: 'The site-builder agent writes the pages',
  inputSchema: PlannedSchema,
  outputSchema: BuiltSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const pages = inputData.pages
      .map(page => `### ${page.title} (${page.route}) → ${page.file}\n${page.content}`)
      .join('\n\n');
    const designInstructions = inputData.design
      ? `

## Follow the Figma design
Renders of each section are attached. Reproduce them closely: section order, layout (direction, alignment, gaps, padding), type sizes and weights, colors (through the tokens), corner radii and image placement. Use the text from the design verbatim. The outline below gives exact values; use Tailwind's scale where it's close and arbitrary values (e.g. \`text-[82px]\`, \`gap-[64px]\`) where it isn't. Where the design has tablet or mobile frames for a page, match them at those widths (mobile below 768px, tablet 768–1023px, desktop from 1024px; Tailwind's md: and lg:). Without them, make the desktop design stack gracefully on small screens. Frames under "Shared UI" show states of shared parts, such as the open mobile menu: build them into the shared layout, not as pages. If some renders weren't attached (image limits), follow the outline for those.

Images are already in src/assets/images/; use them with <Image> from astro:assets as described in AGENTS.md. Fonts are self-hosted and available through font-heading and font-body.

${designPromptSection(inputData.design)}`
      : '';
    const summary = await runBuilder(
      mastra,
      inputData.siteDir,
      `Build the pages of this new site. The template, design tokens (src/styles/tokens.json), navigation (src/data/site.json) and brief (.factory/brief.md) are already in place.

Replace the placeholder home page (src/pages/index.astro) and create the other pages listed below, with the content given. Keep src/pages/404.astro and adjust its wording to the site if useful.

## Pages
${pages}${designInstructions}${dependenciesPromptSection(inputData.dependencies)}`,
      {
        requestContext,
        // Only the renders of the pages being built (and shared UI); at most 20 go in, desktop first.
        images: rendersForPages(
          inputData.design?.sectionRenders ?? [],
          inputData.pages.map(page => page.designPage),
          SHARED_UI_PAGE,
        ),
        progress: writer, signal: abortSignal,
      },
    );
    const reverted = await revertUnapprovedProtectedChanges(inputData.siteDir);
    const notes = reverted.length ? [...inputData.notes, `Reverted changes to protected files: ${reverted.join(', ')}`] : inputData.notes;
    return { ...inputData, builderSummary: summary, notes };
  },
});

const verify = createStep({
  id: 'verify',
  description: 'Run type check, build and infrastructure synth; let the builder fix failures',
  inputSchema: BuiltSchema,
  outputSchema: BuiltSchema.extend({ checks: z.string() }),
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const result = await verifyWithFixes(mastra, inputData.siteDir, { requestContext, progress: writer, signal: abortSignal });
    const notes = [...inputData.notes];
    if (result.fixRounds) notes.push(`The builder fixed check failures in ${result.fixRounds} round(s).`);
    if (result.reverted.length) notes.push(`Reverted changes to protected files: ${result.reverted.join(', ')}`);
    return { ...inputData, checks: checksLine(result.checks), notes };
  },
});

const look = createStep({
  id: 'look',
  description: 'Take screenshots of the pages (desktop and mobile); the builder fixes what looks broken',
  inputSchema: BuiltSchema.extend({ checks: z.string() }),
  outputSchema: BuiltSchema.extend({ checks: z.string(), visual: VisualCheckSchema }),
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const routes = inputData.pages.map(page => page.route).filter(route => route.startsWith('/')).slice(0, 5);
    const visual = await visualCheck(mastra, inputData.siteDir, routes.length ? routes : ['/'], {
      change: `A new site, "${inputData.siteName}", with these pages: ${inputData.pages.map(page => `${page.title} (${page.route})`).join(', ')}.${inputData.design ? ' Built from a Figma design (its renders were shown to you while building).' : ''}`,
      requestContext,
      progress: writer, signal: abortSignal,
    });
    return {
      ...inputData,
      checks: visual.checks ? checksLine(visual.checks) : inputData.checks,
      notes: [...inputData.notes, ...visualNotes(visual)],
      visual,
    };
  },
});

const publish = createStep({
  id: 'publish',
  description: 'Commit, push the branch and open the merge request',
  inputSchema: BuiltSchema.extend({ checks: z.string(), visual: VisualCheckSchema }),
  outputSchema: OutputSchema,
  execute: async ({ inputData }) => {
    const work = await openWorkCopy(inputData.projectPath, inputData.siteDir);
    await commitWork(inputData.siteDir, `Build pages for ${inputData.siteName}`);
    const screenshots = await screenshotsMarkdown(work, inputData.visual);
    const notes = screenshots.note && !inputData.notes.includes(screenshots.note) ? [...inputData.notes, screenshots.note] : inputData.notes;
    // Short on purpose: pages, design source, checks, and what merging does.
    const description = [
      `New **${inputData.siteName}** site from a Software Factory chat${inputData.design ? `, built from [this Figma design](${inputData.design.fileUrl})` : ''}.`,
      '',
      `**Pages:** ${inputData.pages.map(page => `${page.title} (\`${page.route}\`)`).join(', ')}`,
      ...(inputData.dependencies.length ? [`**Libraries:** ${inputData.dependencies.map(dependency => `\`${dependency.name}\` (${dependency.reason})`).join(', ')}`] : []),
      `**Checks:** ${inputData.checks}`,
      ...(notes.length ? ['', ...notes.map(note => `Note: ${note}`)] : []),
      ...(screenshots.markdown ? ['', screenshots.markdown] : []),
      '',
      `Merging deploys the site. The first deploy creates the S3 website (stack \`sf-site-${inputData.slug}\`).`,
    ].join('\n');
    const mr = await publishMergeRequest(work, inputData.branch, { title: `Create ${inputData.siteName} site`, description });
    return {
      mergeRequestUrl: mr.url,
      branch: inputData.branch,
      pages: inputData.pages.map(({ route, title }) => ({ route, title })),
      checks: inputData.checks,
      notes,
    };
  },
});

export const createSiteWorkflow = createWorkflow({
  id: 'create-site',
  description:
    'Create a new site in an existing, empty GitLab project (created by a human) and open a merge request, optionally from a Figma design. Run only after the user approved the site plan in chat.',
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
})
  .then(prepare)
  .then(design)
  .then(plan)
  .then(build)
  .then(verify)
  .then(look)
  .then(publish)
  .commit();
