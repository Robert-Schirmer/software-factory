import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { extractDesign, figmaTarget } from '../factory/figma-extract';
import { changedPaths } from '../factory/git';
import { requireAnthropicKey } from '../factory/models';
import { routesForChangedFiles } from '../factory/screenshots';
import { figmaClientFor, parseFigmaUrl } from '../integrations/figma';
import { checkoutRemoteBranch } from '../factory/git';
import { signedInUser } from '../factory/user-keys';
import {
  checkoutWorkBranch,
  developerMergeRequest,
  pushToDeveloperMergeRequest,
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
 *
 * When the user explicitly asks, it can instead add a commit to a developer's
 * merge request (mergeRequest): only an open one in the site's own project,
 * from an unprotected branch. The push is never forced (refused if the
 * developer pushed meanwhile), and the factory explains its commit in a
 * comment instead of editing their description. Infrastructure files and
 * libraries stay out of it, as in every quick iteration.
 */

const InputSchema = z.object({
  projectPath: z.string().describe('GitLab project path of the site, e.g. "factory-group/test-website"'),
  feedback: z.string().min(1).describe("The user's feedback, in their words plus anything clarified in chat"),
  visualCheck: z
    .boolean()
    .optional()
    .describe('True only if the user asked to check how it looks, or the feedback is a large visual change (reworking a whole section or page). Never for small tweaks.'),
  mergeRequest: z
    .string()
    .optional()
    .describe(
      "Only when the user explicitly asked to change a developer's (non-factory) merge request: its link or number. Leave out to iterate on the site's open factory merge request.",
    ),
});

const OutputSchema = z.object({
  mergeRequestUrl: z.string(),
  summary: z.string(),
  filesChanged: z.array(z.string()),
  checks: z.string(),
  notes: z.array(z.string()),
});

const OpenMrSchema = z.object({
  iid: z.number(),
  url: z.string(),
  title: z.string(),
  branch: z.string(),
  /** Set for a developer's merge request: whose it is, and the commit the factory started from. */
  developer: z.object({ author: z.string(), sha: z.string() }).nullable(),
});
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
    const developer = inputData.mergeRequest ? await developerMergeRequest(work.gitlab, work.project, inputData.mergeRequest) : null;
    if (developer) {
      const head = await checkoutRemoteBranch(work.siteDir, developer.branch);
      if (head !== developer.sha) {
        throw new Error(`${developer.branch} changed while the factory was getting ready (someone pushed). Ask again to work on the latest commit.`);
      }
      const { author, sha, ...mr } = developer;
      return { ...inputData, siteDir: work.siteDir, openMr: { ...mr, developer: { author, sha } }, notes: [] };
    }
    if (!work.openMr) {
      throw new Error('This site has no open factory merge request to iterate on. Plan the change with plan_site_change and update-site instead.');
    }
    await checkoutWorkBranch(work, 'update');
    return { ...inputData, siteDir: work.siteDir, openMr: { ...work.openMr, developer: null }, notes: [] };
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
  execute: async ({ inputData, requestContext }) => {
    const files = await changedPaths(inputData.siteDir);
    if (files.length === 0) throw new Error('The feedback produced no file changes, so nothing was pushed.');
    const commit = await commitWork(inputData.siteDir, inputData.summary, `Feedback: ${inputData.feedback}`);
    const work = await openWorkCopy(inputData.projectPath, inputData.siteDir);
    const screenshots = await screenshotsMarkdown(work, inputData.visual);
    const notes = screenshots.note && !inputData.notes.includes(screenshots.note) ? [...inputData.notes, screenshots.note] : inputData.notes;
    const details = `**Files:** ${files.map(file => `\`${file}\``).join(', ')}\n**Checks:** ${inputData.checks}${screenshots.markdown ? `\n\n${screenshots.markdown}` : ''}`;

    const { developer, ...openMr } = inputData.openMr;
    if (developer) {
      const requestedBy = signedInUser(requestContext)?.name;
      const pushed = await pushToDeveloperMergeRequest(
        work,
        { ...openMr, ...developer },
        [
          '### 🏭 Change from the Software Factory',
          '',
          `${requestedBy ? `${requestedBy} asked` : 'Someone asked'} the factory, in its chat, for this change: ${inputData.summary}`,
          '',
          `**Commit:** ${commit ? commit.slice(0, 8) : '(none)'} on top of ${developer.sha.slice(0, 8)}`,
          details,
        ].join('\n'),
      );
      return {
        mergeRequestUrl: pushed.url,
        summary: inputData.summary,
        filesChanged: files,
        checks: inputData.checks,
        notes: [...notes, `Pushed to ${developer.author}'s branch ${openMr.branch}. A comment on the merge request explains the change.`],
      };
    }

    const updated = await updateMergeRequest(work, openMr, { section: `${inputData.summary}\n\n${details}` });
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
    "Quick iteration: apply the user's feedback directly to the site's open factory merge request and push a commit. No plan or approval round. Only when the site has an open factory MR, or, with mergeRequest, on a developer's open merge request the user explicitly asked to change.",
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
})
  .then(prepare)
  .then(apply)
  .then(verify)
  .then(look)
  .then(push)
  .commit();
