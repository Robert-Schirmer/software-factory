import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { extractDesign, figmaTarget } from '../factory/figma-extract';
import { changedPaths } from '../factory/git';
import { requireAnthropicKey } from '../factory/models';
import { routesForChangedFiles } from '../factory/screenshots';
import { figmaClientFor, parseFigmaUrl } from '../integrations/figma';
import {
  checkoutWorkBranch,
  checksLine,
  commitWork,
  openWorkCopy,
  prepareWorkCopy,
  revertUnapprovedProtectedChanges,
  runBuilder,
  updateMergeRequest,
  verifyWithFixes,
  screenshotsMarkdown,
  SKIPPED_VISUAL_CHECK,
  visualCheck,
  VisualCheckSchema,
  visualNotes,
} from '../factory/pipeline';

/**
 * Quick iteration on a site's open factory merge request: the builder applies
 * the user's feedback directly (no planner, no approval round), the fast checks
 * run, and the result is pushed to the same MR. The full plan-and-approve flow
 * (update-site) is for starting a change when no factory MR is open.
 */

const InputSchema = z.object({
  projectPath: z.string().describe('GitLab project path of the site, e.g. "factory-group/test-website"'),
  feedback: z.string().min(1).describe("The user's feedback, in their words plus anything clarified in chat"),
  visualCheck: z
    .boolean()
    .optional()
    .describe('True only if the user asked to check how it looks, or the feedback is a large visual change (reworking a whole section or page). Never for small tweaks.'),
});

const OutputSchema = z.object({
  mergeRequestUrl: z.string(),
  summary: z.string(),
  filesChanged: z.array(z.string()),
  checks: z.string(),
  notes: z.array(z.string()),
});

const OpenMrSchema = z.object({ iid: z.number(), url: z.string(), title: z.string(), branch: z.string() });
const ContextSchema = InputSchema.extend({ siteDir: z.string(), openMr: OpenMrSchema, notes: z.array(z.string()) });
const AppliedSchema = ContextSchema.extend({ summary: z.string() });
const VerifiedSchema = AppliedSchema.extend({ checks: z.string() });
const LookedSchema = VerifiedSchema.extend({ visual: VisualCheckSchema });

/** The builder ends its reply with "Summary: …"; fall back to the feedback itself. */
export function extractSummary(builderReply: string, feedback: string): string {
  const match = builderReply.match(/^\s*Summary:\s*(.+?)\s*$/im);
  const summary = (match?.[1] ?? feedback.split('\n')[0]).replace(/[*`_]/g, '').trim();
  if (summary.length <= 70) return summary;
  const cut = summary.slice(0, 68);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 67).trimEnd()}…`;
}

const prepare = createStep({
  id: 'prepare',
  description: "Sync the work copy to the open factory merge request's branch",
  inputSchema: InputSchema,
  outputSchema: ContextSchema,
  execute: async ({ inputData, requestContext }) => {
    requireAnthropicKey(requestContext);
    const work = await prepareWorkCopy(inputData.projectPath, { forNewSite: false });
    if (!work.openMr) {
      throw new Error('This site has no open factory merge request to iterate on. Plan the change with plan_site_change and update-site instead.');
    }
    await checkoutWorkBranch(work, 'update');
    return { ...inputData, siteDir: work.siteDir, openMr: work.openMr, notes: [] };
  },
});

const apply = createStep({
  id: 'apply',
  description: 'The site-builder agent applies the feedback',
  inputSchema: ContextSchema,
  outputSchema: AppliedSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    // Feedback may point at a Figma frame or section: show it to the builder.
    const links = [...inputData.feedback.matchAll(/https:\/\/(?:www\.)?figma\.com\/\S+/g)].flatMap(match => {
      const parsed = parseFigmaUrl(match[0]);
      return parsed ? [parsed] : [];
    });
    const link = links.length ? figmaTarget(links) : null;
    let designSection = '';
    let renders: { label: string; path: string }[] = [];
    if (link) {
      const design = await extractDesign(figmaClientFor(requestContext), link, {
        renderDir: join(tmpdir(), 'software-factory-renders', `iterate-${Date.now()}`),
        siteDir: inputData.siteDir,
      });
      designSection = `\n\n## Referenced Figma design\nRenders are attached. Match the referenced part closely (layout, spacing, type, colors through the tokens; arbitrary Tailwind values where the scale doesn't fit). Images it uses are in src/assets/images/.\n\n${design.frames.map(frame => frame.outline).join('\n\n')}`;
      renders = design.frames.flatMap(frame => [
        ...(frame.render ? [{ label: frame.name, path: frame.render }] : []),
        ...frame.sections.flatMap(section => (section.render ? [{ label: `${frame.name}: ${section.name}`, path: section.render }] : [])),
      ]).slice(0, 8);
    }
    const reply = await runBuilder(
      mastra,
      inputData.siteDir,
      `Apply this feedback to the site. It's a quick iteration on an open merge request, so make the smallest change that does what's asked and nothing else.

## Feedback
${inputData.feedback}

Don't change protected files or .factory/ files. When you're done, run \`npm run check\` and \`npm run build\` and fix any errors.
End your reply with one line: "Summary: <what you changed, at most 12 words>".${designSection}`,
      { requestContext, images: renders, progress: writer, signal: abortSignal },
    );
    const reverted = await revertUnapprovedProtectedChanges(inputData.siteDir);
    const notes = reverted.length
      ? [...inputData.notes, `Infrastructure files can't change in a quick iteration; reverted ${reverted.join(', ')}. Ask for that as a planned change.`]
      : inputData.notes;
    return { ...inputData, summary: extractSummary(reply, inputData.feedback), notes };
  },
});

const verify = createStep({
  id: 'verify',
  description: 'Run type check and build (no infrastructure synth); let the builder fix failures',
  inputSchema: AppliedSchema,
  outputSchema: VerifiedSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const result = await verifyWithFixes(mastra, inputData.siteDir, { requestContext, fast: true, maxFixRounds: 1, progress: writer, signal: abortSignal });
    return { ...inputData, checks: checksLine(result.checks) };
  },
});

const look = createStep({
  id: 'look',
  description: 'Only when asked or for large visual changes: take screenshots of the changed pages (desktop and mobile); the builder fixes what looks broken',
  inputSchema: VerifiedSchema,
  outputSchema: LookedSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    // Quick iterations skip it unless asked or the change is large.
    if (!inputData.visualCheck) return { ...inputData, visual: SKIPPED_VISUAL_CHECK };
    const routes = routesForChangedFiles(await changedPaths(inputData.siteDir));
    const visual = await visualCheck(mastra, inputData.siteDir, routes, { change: inputData.feedback, requestContext, fast: true, progress: writer, signal: abortSignal });
    return {
      ...inputData,
      checks: visual.checks ? checksLine(visual.checks) : inputData.checks,
      notes: [...inputData.notes, ...visualNotes(visual)],
      visual,
    };
  },
});

const push = createStep({
  id: 'push',
  description: 'Commit, push to the merge request and add a one-line update to its description',
  inputSchema: LookedSchema,
  outputSchema: OutputSchema,
  execute: async ({ inputData }) => {
    const files = await changedPaths(inputData.siteDir);
    if (files.length === 0) throw new Error('The feedback produced no file changes, so nothing was pushed.');
    await commitWork(inputData.siteDir, inputData.summary, `Feedback: ${inputData.feedback}`);
    const work = await openWorkCopy(inputData.projectPath, inputData.siteDir);
    const screenshots = await screenshotsMarkdown(work, inputData.visual);
    const notes = screenshots.note && !inputData.notes.includes(screenshots.note) ? [...inputData.notes, screenshots.note] : inputData.notes;
    const updated = await updateMergeRequest(work, inputData.openMr, {
      section: `${inputData.summary}\n\n**Files:** ${files.map(file => `\`${file}\``).join(', ')}\n**Checks:** ${inputData.checks}${screenshots.markdown ? `\n\n${screenshots.markdown}` : ''}`,
    });
    return {
      mergeRequestUrl: updated.url,
      summary: inputData.summary,
      filesChanged: files,
      checks: inputData.checks,
      notes,
    };
  },
});

export const iterateSiteWorkflow = createWorkflow({
  id: 'iterate-site',
  description:
    "Quick iteration: apply the user's feedback directly to the site's open factory merge request and push a commit. No plan or approval round. Only when the site has an open factory MR.",
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
})
  .then(prepare)
  .then(apply)
  .then(verify)
  .then(look)
  .then(push)
  .commit();
