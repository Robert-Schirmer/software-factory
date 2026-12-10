import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { loadConfig, requireGitLab } from '../config';
import { requireAnthropicKey } from '../factory/models';
import {
  type CiResult,
  type CiStart,
  ChangeReviewSchema,
  RISKS,
  changeReviewPrompt,
  formatMergeRequestReview,
  needsSecurityReview,
  rateReview,
  startChecks,
  waitForChecks,
} from '../factory/review';
import { SecurityReviewSchema, collectReviewInput, reviewPrompt } from '../factory/security';
import { signedInUser } from '../factory/user-keys';
import { FACTORY_BRANCH_PREFIX, createGitLabClient, parseMergeRequestRef } from '../integrations/gitlab';

/**
 * Review of any GitLab merge request the factory's service account can see,
 * only when someone asks for it in chat:
 * - runs the project's CI (build and checks) on the latest commit, or reuses a
 *   run already done on it; CI on branches doesn't run on every push;
 * - the mr-reviewer agent summarizes the changes and gives the merge request one
 *   overall risk (low, medium, high); infrastructure and pipeline changes make
 *   it high;
 * - the security auditor looks for security problems, only when the merge
 *   request is high risk or the user asked for a security review;
 * - one comment on the merge request with all of it.
 * Changes no code, never merges, and never runs CI on the default branch.
 */

/** How long to wait for CI before reporting it as still running. */
const CI_TIMEOUT_MS = Number(process.env.FACTORY_CI_TIMEOUT_MINUTES || 20) * 60_000;
const CI_POLL_MS = 15_000;

const InputSchema = z.object({
  mergeRequest: z
    .string()
    .optional()
    .describe('The merge request to review: its full GitLab link (any project), or its number ("12" / "!12") together with projectPath'),
  projectPath: z
    .string()
    .optional()
    .describe(
      'GitLab project path, e.g. "factory-group/test-website". Needed with a bare number. Alone, it reviews the open factory merge request, or else the project\'s only open merge request (it lists them if there are several)',
    ),
  rerunChecks: z.boolean().optional().describe('Run CI again even if it already ran on this commit (e.g. the user asks to re-run, or suspects a flaky failure)'),
  securityReview: z
    .boolean()
    .optional()
    .describe('Always run the security audit. Only when the user asks for a security review or audit; otherwise it runs only for high risk merge requests'),
});

const CiSchema = z.object({
  state: z.enum(['passed', 'failed', 'canceled', 'manual', 'running', 'not-run']),
  webUrl: z.string().nullable(),
  sha: z.string().nullable(),
  reused: z.boolean(),
  failedJobs: z.array(z.object({ name: z.string(), stage: z.string(), webUrl: z.string(), logTail: z.string() })),
  note: z.string().nullable(),
});

const OutputSchema = z.object({
  mergeRequestUrl: z.string(),
  risk: z.enum(RISKS),
  riskReasons: z.array(z.string()),
  ci: z.object({ state: CiSchema.shape.state, url: z.string().nullable(), failedJobs: z.array(z.string()), note: z.string().nullable() }),
  securityVerdict: z.enum(['no-issues', 'issues', 'blocking', 'not-reviewed']).describe('not-reviewed: low risk, and no security review was asked for'),
  findingCount: z.number(),
  infrastructureFilesChanged: z.number(),
  report: z.string().describe('The review in Markdown, as posted on the merge request'),
  commentPosted: z.boolean(),
  fromFactory: z.boolean().describe('Whether this is a factory MR on a factory site (the factory can then apply fixes to it)'),
});

const ContextSchema = z.object({
  projectId: z.number(),
  mr: z.object({ iid: z.number(), url: z.string(), title: z.string(), sourceBranch: z.string(), fromFactory: z.boolean(), fromFork: z.boolean() }),
  defaultBranch: z.string(),
  headSha: z.string(),
  infraFiles: z.array(z.string()),
  changePrompt: z.string(),
  securityPrompt: z.string(),
  truncated: z.boolean(),
  rerunChecks: z.boolean(),
  securityRequested: z.boolean(),
});

const CiStartSchema = z.union([
  z.object({ state: z.enum(['started', 'reused']), pipelineId: z.number(), webUrl: z.string(), sha: z.string(), status: z.string() }),
  z.object({ state: z.literal('not-run'), reason: z.string() }),
]);
const StartedSchema = ContextSchema.extend({ ciStart: CiStartSchema });
const ReviewedSchema = StartedSchema.extend({ changes: ChangeReviewSchema, security: SecurityReviewSchema.nullable() });
const CheckedSchema = ReviewedSchema.extend({ ci: CiSchema });

const gitlabClient = () => createGitLabClient(requireGitLab(loadConfig()));

const prepare = createStep({
  id: 'prepare',
  description: 'Find the merge request and collect what it changes (through the GitLab API)',
  inputSchema: InputSchema,
  outputSchema: ContextSchema,
  execute: async ({ inputData, requestContext }) => {
    requireAnthropicKey(requestContext);
    const gitlab = gitlabClient();
    const ref = inputData.mergeRequest ? parseMergeRequestRef(inputData.mergeRequest) : null;
    if (inputData.mergeRequest && !ref) throw new Error(`"${inputData.mergeRequest}" isn't a merge request link or number.`);
    const projectPath = ref?.projectPath ?? inputData.projectPath;
    if (!projectPath) throw new Error('Give the merge request link, or the project together with the merge request number.');

    const project = await gitlab.getProject(projectPath);
    if (!project) {
      throw new Error(`The factory can't see ${projectPath}. Its GitLab service account needs at least Developer access to that project or its group to review it and run CI.`);
    }

    let iid = ref?.iid;
    if (iid === undefined) {
      // The open factory MR first; otherwise the project's only open MR (a developer's, for example).
      const factoryMr = await gitlab.openFactoryMergeRequest(project.id);
      if (factoryMr) iid = factoryMr.iid;
      else {
        const branch = project.default_branch ?? 'main';
        const open = (await gitlab.listOpenMergeRequests(project.id)).filter(mr => mr.target_branch === branch);
        if (!open.length) throw new Error(`${projectPath} has no open merge requests into ${branch}.`);
        if (open.length > 1) {
          const list = open.slice(0, 10).map(mr => `!${mr.iid} "${mr.title}" by ${mr.author.name} (${mr.web_url})`);
          throw new Error(`${projectPath} has ${open.length} open merge requests. Ask the user which one to review: ${list.join('; ')}`);
        }
        iid = open[0]!.iid;
      }
    }

    const mr = await gitlab.getMergeRequest(project.id, iid).catch(() => null);
    if (!mr) throw new Error(`Merge request !${iid} wasn't found in ${projectPath}.`);
    if (mr.state !== 'opened') throw new Error(`Merge request !${iid} is ${mr.state}; only open merge requests are reviewed.`);
    if (!mr.sha) throw new Error(`Merge request !${iid} has no commits to review yet.`);

    const input = await collectReviewInput(gitlab, project.id, { iid: mr.iid, sha: mr.sha });
    if (input.changedFiles.length === 0) throw new Error(`Merge request !${iid} doesn't change any files.`);

    const sameProject = (mr.source_project_id ?? project.id) === project.id;
    const summary = { iid: mr.iid, title: mr.title, targetBranch: mr.target_branch };
    return {
      projectId: project.id,
      mr: {
        iid: mr.iid,
        url: mr.web_url,
        title: mr.title,
        sourceBranch: mr.source_branch,
        fromFactory: mr.source_branch.startsWith(FACTORY_BRANCH_PREFIX) && sameProject,
        fromFork: !sameProject,
      },
      defaultBranch: project.default_branch ?? 'main',
      headSha: input.headSha,
      infraFiles: input.infraFiles,
      changePrompt: changeReviewPrompt(input, { ...summary, description: mr.description ?? null }, project.path_with_namespace),
      securityPrompt: reviewPrompt(input, summary, project.path_with_namespace),
      truncated: input.truncated,
      rerunChecks: inputData.rerunChecks ?? false,
      securityRequested: inputData.securityReview ?? false,
    };
  },
});

const startCi = createStep({
  id: 'start-checks',
  description: "Start the project's CI on the latest commit, or reuse a run already done on it",
  inputSchema: ContextSchema,
  outputSchema: StartedSchema,
  execute: async ({ inputData }) => {
    let ciStart: CiStart;
    try {
      ciStart = await startChecks(
        gitlabClient(),
        {
          projectId: inputData.projectId,
          iid: inputData.mr.iid,
          sourceBranch: inputData.mr.sourceBranch,
          defaultBranch: inputData.defaultBranch,
          sha: inputData.headSha,
          fromFork: inputData.mr.fromFork,
        },
        { rerun: inputData.rerunChecks },
      );
    } catch (error) {
      ciStart = { state: 'not-run', reason: `Couldn't start CI: ${(error as Error).message}` };
    }
    return { ...inputData, ciStart };
  },
});

const review = createStep({
  id: 'review',
  description: 'The reviewer summarizes the changes and gives one overall risk; for high risk (or when asked), the security auditor then checks them. Runs while CI does',
  inputSchema: StartedSchema,
  outputSchema: ReviewedSchema,
  execute: async ({ inputData, mastra, requestContext }) => {
    const reviewed = await mastra.getAgent('mrReviewer').generate(inputData.changePrompt, { structuredOutput: { schema: ChangeReviewSchema }, requestContext });
    const changes = ChangeReviewSchema.parse(reviewed.object);
    // Rated with the fixed rules (infrastructure is always high) before deciding.
    const rated = rateReview(changes, inputData.infraFiles, null);
    if (!needsSecurityReview(rated, inputData.securityRequested)) return { ...inputData, changes, security: null };
    const audited = await mastra.getAgent('securityAuditor').generate(inputData.securityPrompt, { structuredOutput: { schema: SecurityReviewSchema }, requestContext });
    return { ...inputData, changes, security: SecurityReviewSchema.parse(audited.object) };
  },
});

const waitCi = createStep({
  id: 'wait-checks',
  description: 'Wait for CI to finish and collect any failures',
  inputSchema: ReviewedSchema,
  outputSchema: CheckedSchema,
  execute: async ({ inputData }) => {
    let ci: CiResult;
    try {
      ci = await waitForChecks(gitlabClient(), inputData.projectId, inputData.ciStart, { timeoutMs: CI_TIMEOUT_MS, intervalMs: CI_POLL_MS });
    } catch (error) {
      const webUrl = inputData.ciStart.state === 'not-run' ? null : inputData.ciStart.webUrl;
      ci = { state: 'running', webUrl, sha: null, reused: false, failedJobs: [], note: `Couldn't read the pipeline's result: ${(error as Error).message}` };
    }
    return { ...inputData, ci };
  },
});

const report = createStep({
  id: 'report',
  description: 'Post the review on the merge request and return it to the chat',
  inputSchema: CheckedSchema,
  outputSchema: OutputSchema,
  execute: async ({ inputData, requestContext }) => {
    const rated = rateReview(inputData.changes, inputData.infraFiles, inputData.security);
    const markdown = formatMergeRequestReview(rated, inputData.security, inputData.ci, {
      headSha: inputData.headSha,
      requestedBy: signedInUser(requestContext)?.name ?? null,
      truncated: inputData.truncated,
      infraFiles: inputData.infraFiles,
    });
    let commentPosted = false;
    try {
      await gitlabClient().commentOnMergeRequest(inputData.projectId, inputData.mr.iid, markdown);
      commentPosted = true;
    } catch (error) {
      console.warn(`[software-factory] Couldn't post the review on !${inputData.mr.iid}: ${(error as Error).message}`);
    }
    return {
      mergeRequestUrl: inputData.mr.url,
      risk: rated.risk,
      riskReasons: rated.riskReasons,
      ci: { state: inputData.ci.state, url: inputData.ci.webUrl, failedJobs: inputData.ci.failedJobs.map(job => job.name), note: inputData.ci.note },
      securityVerdict: inputData.security?.verdict ?? ('not-reviewed' as const),
      findingCount: inputData.security?.findings.length ?? 0,
      infrastructureFilesChanged: inputData.infraFiles.length,
      report: markdown,
      commentPosted,
      fromFactory: inputData.mr.fromFactory,
    };
  },
});

export const reviewMergeRequestWorkflow = createWorkflow({
  id: 'review-merge-request',
  description:
    "Review of any GitLab merge request the factory can access, only when the user asks for one (a review, a security review, or to run the checks/CI). Give the MR link. Runs the project's CI on the latest commit, summarizes the changes with one overall low/medium/high risk (infrastructure changes are always high), checks security for high risk or when asked (securityReview), posts it all as a comment on the MR, and returns it. Changes no code.",
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
})
  .then(prepare)
  .then(startCi)
  .then(review)
  .then(waitCi)
  .then(report)
  .commit();
