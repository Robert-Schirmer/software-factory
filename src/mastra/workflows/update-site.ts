import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  checkoutWorkBranch,
  checksLine,
  commitWork,
  openWorkCopy,
  outsideChanges,
  prepareWorkCopy,
  publishMergeRequest,
  revertUnapprovedProtectedChanges,
  addPlannedDependencies,
  dependenciesPromptSection,
  runBuilder,
  screenshotsMarkdown,
  SKIPPED_VISUAL_CHECK,
  visualCheck,
  VisualCheckSchema,
  visualNotes,
  updateMergeRequest,
  verifyWithFixes,
} from '../factory/pipeline';
import { changedPaths } from '../factory/git';
import { requireAnthropicKey } from '../factory/models';
import { routesForChangedFiles } from '../factory/screenshots';
import { planOwner, planStore } from '../factory/plan-store';
import { reconcileSitePlan } from '../factory/reconcile';
import { readSitePlan, readSiteState, writeSitePlan, writeSiteState } from '../factory/site-files';
import { ChangePlanSchema, isProtectedPath } from '../schemas';

const InputSchema = z.object({
  planId: z.string().min(1).describe('The planId plan_site_change returned for the plan the user approved'),
});

/** The approved plan, loaded from the plan store (never from the caller). */
const PlannedSchema = z.object({
  planId: z.string(),
  projectPath: z.string(),
  request: z.string(),
  changePlan: ChangePlanSchema,
});

const OutputSchema = z.object({
  mergeRequestUrl: z.string(),
  /** True when the change was added to the site's already-open factory MR. */
  addedToOpenMergeRequest: z.boolean(),
  branch: z.string(),
  summary: z.string(),
  outsideChanges: z.array(z.string()),
  checks: z.string(),
  notes: z.array(z.string()),
});

const CommitSchema = z.object({ sha: z.string(), author: z.string(), date: z.string(), subject: z.string() });

const OpenMrSchema = z.object({ iid: z.number(), url: z.string(), title: z.string(), branch: z.string() });

const ContextSchema = PlannedSchema.extend({
  siteDir: z.string(),
  baseSha: z.string(),
  branch: z.string(),
  openMr: OpenMrSchema.nullable(),
  siteName: z.string(),
  outside: z.array(CommitSchema),
  notes: z.array(z.string()),
});

const AppliedSchema = ContextSchema.extend({ builderSummary: z.string() });
const VerifiedSchema = AppliedSchema.extend({ checks: z.string() });
const LookedSchema = VerifiedSchema.extend({ visual: VisualCheckSchema });

/** Protected paths the approved plan explicitly includes. */
const allowedProtected = (plan: z.infer<typeof ChangePlanSchema>) =>
  plan.touchesProtectedFiles ? plan.files.map(file => file.path).filter(isProtectedPath) : [];

const prepare = createStep({
  id: 'prepare',
  description:
    "Load the approved plan, check the project, sync the work copy (to the open factory MR's branch if there is one, otherwise main) and find changes merged outside the factory",
  inputSchema: InputSchema,
  outputSchema: ContextSchema,
  execute: async ({ inputData, requestContext }) => {
    requireAnthropicKey(requestContext);
    const { projectPath, request, plan } = planStore().get(inputData.planId, planOwner(requestContext));
    const work = await prepareWorkCopy(projectPath, { forNewSite: false });
    const branch = await checkoutWorkBranch(work, 'update');
    const state = readSiteState(work.siteDir);
    // Developer changes are measured on main, whichever branch the change goes to.
    const outside = await outsideChanges(work.siteDir, state.lastReconciledSha, work.baseSha);
    return {
      planId: inputData.planId,
      projectPath,
      request,
      changePlan: plan,
      siteDir: work.siteDir,
      baseSha: work.baseSha,
      branch,
      openMr: work.openMr,
      siteName: state.name,
      outside,
      notes: [],
    };
  },
});

const apply = createStep({
  id: 'apply',
  description: 'The site-builder agent applies the approved change plan',
  inputSchema: ContextSchema,
  outputSchema: AppliedSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const plan = inputData.changePlan;
    const files = plan.files.map(file => `- ${file.action} \`${file.path}\`: ${file.reason}`).join('\n');
    const allowed = allowedProtected(plan);
    await addPlannedDependencies(inputData.siteDir, plan.dependencies);
    const summary = await runBuilder(
      mastra,
      inputData.siteDir,
      `Apply this approved change to the site.

## Request
${inputData.request}

## Approved change plan
${plan.summary}

Files:
${files}

Pages affected: ${plan.pagesAffected.join(', ') || 'none'}
${allowed.length ? `\nThis change is approved to modify these protected files: ${allowed.join(', ')}.` : '\nDon\'t change any protected files.'}${dependenciesPromptSection(plan.dependencies)}

Stay within the plan. If something in the plan turns out to be wrong or impossible, do the closest reasonable thing and say so in your summary.`,
      { requestContext, progress: writer, signal: abortSignal },
    );
    const reverted = await revertUnapprovedProtectedChanges(inputData.siteDir, allowed);
    const notes = reverted.length ? [...inputData.notes, `Reverted unapproved changes to protected files: ${reverted.join(', ')}`] : inputData.notes;
    return { ...inputData, builderSummary: summary, notes };
  },
});

const verify = createStep({
  id: 'verify',
  description: 'Run type check, build and infrastructure synth; let the builder fix failures',
  inputSchema: AppliedSchema,
  outputSchema: VerifiedSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const result = await verifyWithFixes(mastra, inputData.siteDir, {
      allowedProtected: allowedProtected(inputData.changePlan),
      requestContext,
      progress: writer, signal: abortSignal,
    });
    const notes = [...inputData.notes];
    if (result.fixRounds) notes.push(`The builder fixed check failures in ${result.fixRounds} round(s).`);
    if (result.reverted.length) notes.push(`Reverted unapproved changes to protected files: ${result.reverted.join(', ')}`);
    return { ...inputData, checks: checksLine(result.checks), notes };
  },
});

const look = createStep({
  id: 'look',
  description: 'Large visual changes only (the plan says so): take screenshots of the affected pages (desktop and mobile); the builder fixes what looks broken',
  inputSchema: VerifiedSchema,
  outputSchema: LookedSchema,
  execute: async ({ inputData, mastra, requestContext, writer, abortSignal }) => {
    const plan = inputData.changePlan;
    // Only large visual changes (or when asked); small changes skip it.
    if (!plan.visualCheck) return { ...inputData, visual: SKIPPED_VISUAL_CHECK };
    const planned = plan.pagesAffected.filter(route => route.startsWith('/')).slice(0, 4);
    const routes = planned.length ? planned : routesForChangedFiles(await changedPaths(inputData.siteDir));
    const visual = await visualCheck(mastra, inputData.siteDir, routes, {
      change: `${inputData.request}\n\nPlan: ${plan.summary}`,
      requestContext,
      allowedProtected: allowedProtected(plan),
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
  description: 'Update factory state, commit, push the branch and open the merge request',
  inputSchema: LookedSchema,
  outputSchema: OutputSchema,
  execute: async ({ inputData }) => {
    const { siteDir, changePlan: plan } = inputData;
    const work = await openWorkCopy(inputData.projectPath, siteDir);

    // Record that everything on main up to the base commit has been seen,
    // and bring the site plan in line with the code.
    const state = readSiteState(siteDir);
    writeSiteState(siteDir, { ...state, lastReconciledSha: inputData.baseSha });
    let previousPlan = null;
    try {
      previousPlan = readSitePlan(siteDir);
    } catch {
      // Missing or invalid plan: rebuild from the files.
    }
    writeSitePlan(siteDir, reconcileSitePlan(siteDir, previousPlan));

    const committed = await commitWork(siteDir, plan.summary.split('\n')[0].slice(0, 70), `Request: ${inputData.request}`);
    if (!committed) throw new Error('The change produced no file changes, so there is nothing to review.');

    // Short on purpose: what changes, which files, checks, and warnings only when needed.
    const details = [
      ...plan.highlights.map(item => `- ${item}`),
      '',
      `**Files:** ${plan.files.map(file => `\`${file.path}\``).join(', ')}`,
      `**Checks:** ${inputData.checks}`,
      ...(plan.dependencies.length ? [`**New libraries:** ${plan.dependencies.map(dependency => `\`${dependency.name}\` (${dependency.reason})`).join(', ')}`] : []),
      ...(plan.touchesProtectedFiles ? ['', '⚠️ Changes infrastructure or deployment files; review carefully.'] : []),
      ...(inputData.outside.length ? ['', `Built on ${inputData.outside.length} change(s) merged outside the factory.`] : []),
      ...(inputData.notes.length ? ['', ...inputData.notes.map(note => `Note: ${note}`)] : []),
    ].join('\n');

    const screenshots = await screenshotsMarkdown(work, inputData.visual);
    const notes = screenshots.note && !inputData.notes.includes(screenshots.note) ? [...inputData.notes, screenshots.note] : inputData.notes;
    const section = `${plan.summary}\n\n${details}${screenshots.markdown ? `\n\n${screenshots.markdown}` : ''}`;
    const outsideList = inputData.outside.map(commit => `${commit.sha.slice(0, 8)} ${commit.subject} (${commit.author})`);
    if (inputData.openMr) {
      const updated = await updateMergeRequest(work, inputData.openMr, { section });
      return {
        mergeRequestUrl: updated.url,
        addedToOpenMergeRequest: true,
        branch: inputData.branch,
        summary: plan.summary,
        outsideChanges: outsideList,
        checks: inputData.checks,
        notes: [...notes, `Added to the open merge request as update ${updated.round}.`],
      };
    }

    const mr = await publishMergeRequest(work, inputData.branch, {
      title: plan.summary.split('\n')[0].slice(0, 70),
      description: `${section}\n\nMerging deploys this change.`,
      infrastructure: plan.touchesProtectedFiles,
    });
    return {
      mergeRequestUrl: mr.url,
      addedToOpenMergeRequest: false,
      branch: inputData.branch,
      summary: plan.summary,
      outsideChanges: outsideList,
      checks: inputData.checks,
      notes,
    };
  },
});

export const updateSiteWorkflow = createWorkflow({
  id: 'update-site',
  description:
    "Apply an approved change plan to an existing site. If the site has an open factory merge request, the change is added to it; otherwise a new merge request is opened. Run only after plan_site_change produced the plan and the user approved it in chat; pass its planId.",
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
})
  .then(prepare)
  .then(apply)
  .then(verify)
  .then(look)
  .then(publish)
  .commit();
