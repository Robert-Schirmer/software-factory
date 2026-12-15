import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { SITE_DIR_KEY } from '../agents/site-builder';
import { loadConfig, requireGitLab } from '../config';
import { FACTORY_BRANCH_PREFIX, FACTORY_MR_LABEL, type GitLabClient, type GitLabProject, createGitLabClient, parseMergeRequestRef } from '../integrations/gitlab';
import { SITE_FILES } from './site-files';
import { isProtectedPath } from '../schemas';
import { type CheckResult, addDependencies, formatFailures, installDependencies, runSiteChecks } from './checks';
import {
  type CommitSummary,
  FACTORY_AUTHOR,
  changedPaths,
  checkoutRemoteBranch,
  commitAll,
  commitsBetween,
  createBranch,
  isAncestor,
  push,
  pushFastForward,
  restorePaths,
  syncMain,
} from './git';
import { type Screenshot, screenshotBuiltSite, screenshotDir } from './screenshots';
import { siteWorkDir } from './workdir';
import { type StepUsage, estimateStepCost, workModelId } from './models';
import { type ProgressWriter, describeToolCall, describeToolCallStart, reportProgress } from './progress';
import { siteWorkspace } from './workspace';

/**
 * Building blocks shared by the create-site and update-site workflows. All
 * side effects outside the sandboxed work copy (git push, GitLab API) happen
 * here, in step code, never in agent tools.
 */

/** Every factory commit and MR title starts with this, so later runs can tell factory changes from developer changes. */
export const FACTORY_SUBJECT_PREFIX = 'Factory: ';

/** An open factory merge request that further changes are added to. */
export type OpenMergeRequest = { iid: number; url: string; title: string; branch: string };

export type WorkCopy = {
  gitlab: GitLabClient;
  token: string;
  project: GitLabProject;
  siteDir: string;
  /** Current main on GitLab. */
  baseSha: string;
  /** The site's open factory MR, if any: changes go onto it instead of a new MR. */
  openMr: OpenMergeRequest | null;
};

export async function prepareWorkCopy(projectPath: string, options: { forNewSite: boolean }): Promise<WorkCopy> {
  const config = requireGitLab(loadConfig());
  const gitlab = createGitLabClient(config);
  const readiness = await gitlab.checkProjectReadiness(projectPath, { forNewSite: options.forNewSite });
  if (!readiness.ready || !readiness.project) {
    throw new Error(`GitLab project "${projectPath}" isn't ready:\n- ${readiness.problems.join('\n- ')}`);
  }
  const project = readiness.project;

  const mr = options.forNewSite ? null : await gitlab.openFactoryMergeRequest(project.id);
  const openMr = mr ? { iid: mr.iid, url: mr.web_url, title: mr.title, branch: mr.source_branch } : null;

  const siteDir = siteWorkDir(project.path_with_namespace);
  const baseSha = await syncMain(siteDir, project.http_url_to_repo, { token: config.token });
  return { gitlab, token: config.token, project, siteDir, baseSha, openMr };
}

/**
 * Puts the work copy on the branch this change goes to: the open factory MR's
 * branch (so the change is added to that MR), or a new branch.
 */
export async function checkoutWorkBranch(work: WorkCopy, kind: 'create-site' | 'update'): Promise<string> {
  if (work.openMr) {
    await checkoutRemoteBranch(work.siteDir, work.openMr.branch);
    return work.openMr.branch;
  }
  const branch = branchName(kind);
  await createBranch(work.siteDir, branch);
  return branch;
}

/** GitLab access for a work copy prepared in an earlier step (no re-sync). */
export async function openWorkCopy(projectPath: string, siteDir: string): Promise<WorkCopy> {
  const config = requireGitLab(loadConfig());
  const gitlab = createGitLabClient(config);
  const project = await gitlab.getProject(projectPath);
  if (!project) throw new Error(`GitLab project "${projectPath}" not found`);
  if (siteWorkDir(project.path_with_namespace) !== siteDir) throw new Error('Work copy does not belong to this project');
  return { gitlab, token: config.token, project, siteDir, baseSha: '', openMr: null };
}

export function branchName(kind: 'create-site' | 'update', now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  return `${FACTORY_BRANCH_PREFIX}${kind}-${stamp}`;
}

export async function startBranch(siteDir: string, branch: string): Promise<void> {
  await createBranch(siteDir, branch);
}

/**
 * Per-request image limits. Claude takes images up to 8000px a side and 5 MB,
 * in a request of at most 32 MB, but once a conversation holds more than 20
 * images every image in it must be much smaller (2000px). Agents keep opening
 * images while they work, and every step re-sends them all, so a run starts
 * with at most 20 (see also image-guard.ts).
 */
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 5_000_000;
const MAX_TOTAL_IMAGE_BYTES = 20_000_000;

/** A user message with text and images (design renders, screenshots), within the model's image limits. */
export function messageWithImages(text: string, images: { label: string; path: string }[] = []) {
  if (images.length === 0) return text;
  const limit = MAX_IMAGES;
  const content: ({ type: 'text'; text: string } | { type: 'image'; image: Uint8Array; mimeType: string })[] = [{ type: 'text', text }];
  const left: string[] = [];
  let total = 0;
  let count = 0;
  for (const image of images) {
    const bytes = readFileSync(image.path);
    if (count >= limit || bytes.length > MAX_IMAGE_BYTES || total + bytes.length > MAX_TOTAL_IMAGE_BYTES) {
      left.push(image.label);
      continue;
    }
    total += bytes.length;
    count++;
    const mimeType = /\.jpe?g$/i.test(image.path) ? 'image/jpeg' : 'image/png';
    content.push({ type: 'text', text: `Render: ${image.label}` }, { type: 'image', image: new Uint8Array(bytes), mimeType });
  }
  if (left.length) content.push({ type: 'text', text: `Not shown (image limits), use the outline for these: ${left.join('; ')}` });
  return [{ role: 'user' as const, content }];
}

/**
 * The section renders for the pages being built: those of the design pages the
 * planned pages follow, plus shared UI (menus). All renders if the plan names
 * none of the design's pages. Order is kept (desktop first).
 */
export function rendersForPages<T extends { page?: string }>(renders: T[], designPages: (string | undefined)[], sharedPage: string): T[] {
  const key = (page: string | undefined) => page?.trim().toLowerCase() ?? '';
  const wanted = new Set(designPages.map(key).filter(Boolean));
  const known = new Set(renders.map(render => key(render.page)));
  if (![...wanted].some(page => known.has(page))) return renders;
  wanted.add(key(sharedPage));
  return renders.filter(render => wanted.has(key(render.page)));
}

/**
 * Installs the libraries an approved plan adds and commits package.json and
 * package-lock.json on their own, before the builder runs. Later changes the
 * builder makes to those files are then unapproved and reverted as usual.
 */
export async function addPlannedDependencies(siteDir: string, dependencies: { name: string; reason: string }[]): Promise<void> {
  if (dependencies.length === 0) return;
  await addDependencies(siteDir, dependencies);
  await commitWork(siteDir, `Add ${dependencies.map(dependency => dependency.name).join(', ')}`, dependencies.map(dependency => `- ${dependency.name}: ${dependency.reason}`).join('\n'));
}

/** Builder prompt section for libraries the plan added. */
export function dependenciesPromptSection(dependencies: { name: string; reason: string }[]): string {
  if (dependencies.length === 0) return '';
  return `

## Libraries added for this change
These npm packages are installed and in package.json: ${dependencies.map(dependency => `\`${dependency.name}\` (${dependency.reason})`).join(', ')}. Import them in the site code where needed (for client-side code, in a <script> tag in the component, which Astro bundles). Read their type definitions or README in node_modules if you need the API. Don't add other packages.`;
}

/** Request context key for the builder spending of one workflow run, shared by all its builder rounds. */
const BUILD_SPEND_KEY = 'factory.buildSpend';
const DEFAULT_MAX_BUILD_COST = 15;

/** The most the builder may spend in one workflow run, in USD (FACTORY_MAX_BUILD_COST). */
export function maxBuildCost(): number {
  const configured = Number(process.env.FACTORY_MAX_BUILD_COST);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_BUILD_COST;
}

export class BuildBudgetError extends Error {
  constructor(spent: number, limit: number) {
    super(
      `Stopped the builder to save credit: this run's building reached about $${spent.toFixed(2)} of its $${limit.toFixed(2)} limit, so nothing was pushed. Build in smaller steps (for example one page at a time).`,
    );
    this.name = 'BuildBudgetError';
  }
}

/** The run was stopped from the chat (Stop) while the builder worked. */
export class BuildStoppedError extends Error {
  constructor() {
    super('Stopped on request; nothing was pushed.');
    this.name = 'BuildStoppedError';
  }
}

export type BuilderOptions = {
  /** The workflow step's context: the signed-in user (whose key the model uses) and the run's builder spending. */
  requestContext?: RequestContext;
  /** Images attached to the task (design renders, screenshots). */
  images?: { label: string; path: string }[];
  /** The step's stream writer; the chat shows what the builder is doing. */
  progress?: ProgressWriter;
  /** The step's abort signal: stopping the run (Stop in the chat) stops the builder too. */
  signal?: AbortSignal;
};

/**
 * Runs the site-builder agent on the work copy and returns its final summary.
 * Stops it with a BuildBudgetError when the estimated builder spending reaches
 * maxBuildCost(). Spending adds up over every builder round of a workflow run
 * (build, fixes, visual check), through the parent request context.
 */
export async function runBuilder(
  mastra: Mastra,
  siteDir: string,
  task: string,
  options: BuilderOptions = {},
): Promise<string> {
  const { requestContext: parent, images = [], progress, signal } = options;
  // Carry over the signed-in user, whose API key the builder's model uses.
  const requestContext = new RequestContext();
  if (parent) for (const [key, value] of parent.entries()) requestContext.set(key, value);
  requestContext.set(SITE_DIR_KEY, siteDir);
  let spend = requestContext.get(BUILD_SPEND_KEY) as { usd: number } | undefined;
  if (!spend) {
    spend = { usd: 0 };
    parent?.set(BUILD_SPEND_KEY, spend);
    requestContext.set(BUILD_SPEND_KEY, spend);
  }
  const tally = spend;
  const limit = maxBuildCost();
  if (tally.usd >= limit) throw new BuildBudgetError(tally.usd, limit);

  const modelId = workModelId(requestContext);
  if (signal?.aborted) throw new BuildStoppedError();
  const abort = new AbortController();
  // Stopped from outside (the person pressed Stop), as opposed to the spending limit.
  const stop = () => abort.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let actions = 0;
  try {
    // Streamed (not generate) so progress arrives while the model writes, not only when each step ends.
    const output = await mastra.getAgent('siteBuilder').stream(messageWithImages(task, images), {
      requestContext,
      maxSteps: 80,
      abortSignal: abort.signal,
      onChunk: async chunk => {
        if (!progress) return;
        if (chunk.type === 'tool-call-input-streaming-start') {
          const activity = describeToolCallStart(chunk.payload.toolName);
          if (activity) await reportProgress(progress, activity, actions);
        } else if (chunk.type === 'tool-call') {
          actions++;
          const activity = describeToolCall(chunk.payload.toolName, (chunk.payload.args ?? {}) as Record<string, unknown>);
          if (activity) await reportProgress(progress, activity, actions);
        }
      },
      onStepFinish: ({ usage }: { usage?: StepUsage }) => {
        tally.usd += estimateStepCost(modelId, usage);
        if (tally.usd >= limit) abort.abort();
      },
    });
    const text = await output.text;
    if (signal?.aborted) throw new BuildStoppedError();
    if (abort.signal.aborted) throw new BuildBudgetError(tally.usd, limit);
    return text.trim();
  } catch (error) {
    if (signal?.aborted) throw new BuildStoppedError();
    if (abort.signal.aborted && !(error instanceof BuildBudgetError)) throw new BuildBudgetError(tally.usd, limit);
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Reverts protected files the builder changed without approval. `allowed` lists
 * protected paths the approved change plan includes.
 */
export async function revertUnapprovedProtectedChanges(siteDir: string, allowed: string[] = []): Promise<string[]> {
  const changed = await changedPaths(siteDir);
  const unapproved = changed.filter(path => isProtectedPath(path) && !allowed.includes(path));
  await restorePaths(siteDir, unapproved);
  return unapproved;
}

/**
 * Installs dependencies, runs the site checks in the sandbox, and lets the
 * builder fix failures (up to `maxFixRounds`). Throws if checks still fail, so
 * no merge request is opened for a broken site.
 */
export async function verifyWithFixes(
  mastra: Mastra,
  siteDir: string,
  options: { maxFixRounds?: number; allowedProtected?: string[]; requestContext?: RequestContext; fast?: boolean; progress?: ProgressWriter; signal?: AbortSignal } = {},
): Promise<{ checks: CheckResult[]; fixRounds: number; reverted: string[] }> {
  await reportProgress(options.progress, 'Installing packages');
  const install = await installDependencies(siteDir);
  if (!install.ok) throw new Error(`Installing dependencies failed:\n${install.output}`);

  const workspace = siteWorkspace(siteDir);
  const reverted: string[] = [];
  const maxFixRounds = options.maxFixRounds ?? 2;
  for (let round = 0; ; round++) {
    await reportProgress(options.progress, round ? 'Running the checks again' : options.fast ? 'Running the type check and build' : 'Running the type check, build and infrastructure check');
    const checks = await runSiteChecks(workspace, { fast: options.fast });
    if (checks.every(check => check.ok)) return { checks, fixRounds: round, reverted };
    if (round >= maxFixRounds) {
      throw new Error(`Site checks still fail after ${round} fix attempts:\n\n${formatFailures(checks)}`);
    }
    await runBuilder(
      mastra,
      siteDir,
      `The site checks failed. Fix the cause in the site code (not by weakening checks or changing protected files), then run the failing command again to confirm.\n\n${formatFailures(checks)}`,
      { requestContext: options.requestContext, progress: options.progress, signal: options.signal },
    );
    reverted.push(...(await revertUnapprovedProtectedChanges(siteDir, options.allowedProtected)));
  }
}

/**
 * Commits on main since `lastReconciledSha` that didn't come from the factory:
 * changes developers merged directly in GitLab.
 */
export async function outsideChanges(siteDir: string, lastReconciledSha: string | null, mainSha: string): Promise<CommitSummary[]> {
  if (!lastReconciledSha || !(await isAncestor(siteDir, lastReconciledSha, mainSha))) return [];
  const commits = await commitsBetween(siteDir, lastReconciledSha, mainSha);
  return commits.filter(commit => !isFactoryCommit(commit));
}

/** True for commits the factory made, and for the merge or squash commits of factory MRs. */
export function isFactoryCommit(commit: { author: string; subject: string }): boolean {
  return (
    commit.author === FACTORY_AUTHOR.name ||
    commit.subject.startsWith(FACTORY_SUBJECT_PREFIX) ||
    /^Merge branch 'factory\/[^']+' into 'main'$/.test(commit.subject)
  );
}

export async function commitWork(siteDir: string, subject: string, body = ''): Promise<string | null> {
  if ((await changedPaths(siteDir)).length === 0) return null;
  return commitAll(siteDir, `${FACTORY_SUBJECT_PREFIX}${subject}${body ? `\n\n${body}` : ''}`);
}

export async function publishMergeRequest(
  work: WorkCopy,
  branch: string,
  mr: { title: string; description: string; infrastructure?: boolean },
): Promise<{ url: string; iid: number }> {
  await push(work.siteDir, branch, { token: work.token });
  const created = await work.gitlab.createMergeRequest(work.project.id, {
    sourceBranch: branch,
    title: `${FACTORY_SUBJECT_PREFIX}${mr.title}`,
    description: mr.description,
    labels: mr.infrastructure ? [FACTORY_MR_LABEL, 'infrastructure'] : [FACTORY_MR_LABEL],
  });
  return { url: created.web_url, iid: created.iid };
}

/**
 * Pushes further commits to an open factory MR and appends an "Update" section
 * to its description, so reviewers can follow each round of changes.
 */
export async function updateMergeRequest(work: WorkCopy, mr: OpenMergeRequest, update: { section: string }): Promise<{ url: string; iid: number; round: number }> {
  await push(work.siteDir, mr.branch, { token: work.token });
  const current = await work.gitlab.getMergeRequest(work.project.id, mr.iid);
  const description = current.description ?? '';
  const round = (description.match(/^## Update \d+:/gm)?.length ?? 0) + 1;
  await work.gitlab.updateMergeRequest(work.project.id, mr.iid, {
    description: `${description.trimEnd()}\n\n---\n\n## Update ${round}: ${update.section.trimStart()}`,
  });
  return { url: mr.url, iid: mr.iid, round };
}

/** A developer's (non-factory) merge request the user asked the factory to change. */
export type DeveloperMergeRequest = OpenMergeRequest & { author: string; sha: string };

/**
 * Checks that the factory may add commits to a merge request it didn't open:
 * open, in this project (not from a fork), into the default branch, from an
 * unprotected branch other than the default one, on a factory site. Returns
 * null for a factory merge request (the usual iteration applies).
 */
export async function developerMergeRequest(
  gitlab: Pick<GitLabClient, 'getMergeRequest' | 'getProtectedBranch' | 'getFile'>,
  project: Pick<GitLabProject, 'id' | 'path_with_namespace' | 'default_branch'>,
  reference: string,
): Promise<DeveloperMergeRequest | null> {
  const ref = parseMergeRequestRef(reference);
  if (!ref) throw new Error(`"${reference}" isn't a merge request link or number.`);
  if (ref.projectPath && ref.projectPath.toLowerCase() !== project.path_with_namespace.toLowerCase()) {
    throw new Error(`That merge request is in ${ref.projectPath}, not ${project.path_with_namespace}. Pass the site's own project.`);
  }
  const mr = await gitlab.getMergeRequest(project.id, ref.iid).catch(() => null);
  if (!mr) throw new Error(`Merge request !${ref.iid} wasn't found in ${project.path_with_namespace}.`);
  if (mr.state !== 'opened') throw new Error(`Merge request !${ref.iid} is ${mr.state}; only open merge requests can be changed.`);
  if (mr.source_branch.startsWith(FACTORY_BRANCH_PREFIX)) return null;

  const main = project.default_branch ?? 'main';
  const refuse = (why: string) => new Error(`The factory can't add commits to !${mr.iid} ("${mr.title}"): ${why}`);
  if (mr.source_project_id !== undefined && mr.target_project_id !== undefined && mr.source_project_id !== mr.target_project_id) {
    throw refuse("it comes from a fork, which the factory can't push to. The author can make the change, or the factory can open its own merge request.");
  }
  if (mr.target_branch !== main) throw refuse(`it goes into ${mr.target_branch}, not ${main}.`);
  if (mr.source_branch === main) throw refuse(`its source branch is ${main}.`);
  if (await gitlab.getProtectedBranch(project.id, mr.source_branch)) throw refuse(`its branch ${mr.source_branch} is protected.`);
  if (!mr.sha) throw refuse('it has no commits yet.');
  if ((await gitlab.getFile(project.id, SITE_FILES.state, mr.source_branch)) === null) {
    throw refuse(`its branch isn't a factory site (no ${SITE_FILES.state}).`);
  }
  return { iid: mr.iid, url: mr.web_url, title: mr.title, branch: mr.source_branch, author: mr.author.name, sha: mr.sha };
}

/**
 * Pushes the factory's commit to a developer's merge request branch (never
 * forced: refused if they pushed meanwhile) and explains it in a comment
 * instead of editing their description.
 */
export async function pushToDeveloperMergeRequest(work: WorkCopy, mr: DeveloperMergeRequest, comment: string): Promise<{ url: string }> {
  try {
    await pushFastForward(work.siteDir, mr.branch, { token: work.token });
  } catch (error) {
    if (/rejected|non-fast-forward|fetch first|stale info/i.test((error as Error).message)) {
      throw new Error(
        `Nothing was pushed: someone pushed to ${mr.branch} while the factory was working. Ask again to apply the change on top of the latest commit.`,
      );
    }
    throw error;
  }
  await work.gitlab.commentOnMergeRequest(work.project.id, mr.iid, comment);
  return { url: mr.url };
}

/** One line, e.g. "✅ type check, build, infrastructure synth". */
export function checksLine(checks: CheckResult[]): string {
  const failed = checks.filter(check => !check.ok);
  return failed.length
    ? `❌ ${failed.map(check => check.name).join(', ')} failed`
    : `✅ ${checks.map(check => check.name).join(', ')}`;
}

export function commitsMarkdown(commits: CommitSummary[]): string {
  return commits.map(commit => `- ${commit.sha.slice(0, 8)} ${commit.subject} (${commit.author})`).join('\n');
}

/** Identifies the work copy's uncommitted changes, to tell whether the builder changed anything. */
async function changesFingerprint(siteDir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const path of (await changedPaths(siteDir)).sort()) {
    hash.update(`${path}\0`);
    const file = join(siteDir, path);
    if (existsSync(file)) hash.update(readFileSync(file));
  }
  return hash.digest('hex');
}

export const VisualCheckSchema = z.object({
  shots: z.array(z.object({ route: z.string(), viewport: z.enum(['desktop', 'mobile']), path: z.string(), label: z.string() })),
  problems: z.array(z.string()),
  fixed: z.boolean(),
  skipped: z.string().nullable(),
  checks: z.array(z.object({ name: z.string(), command: z.string(), ok: z.boolean(), output: z.string() })).nullable(),
  reverted: z.array(z.string()),
});

/** Notes for the chat and MR about what the visual check did. */
export function visualNotes(result: VisualCheckResult): string[] {
  return [
    ...(result.fixed ? ['The builder fixed what it saw in the screenshots.'] : []),
    ...(result.reverted.length ? [`Reverted unapproved changes to protected files: ${result.reverted.join(', ')}`] : []),
    ...(result.skipped ? [result.skipped] : []),
  ];
}

/** The result when no visual check was wanted: no screenshots and nothing to note. */
export const SKIPPED_VISUAL_CHECK: VisualCheckResult = { shots: [], problems: [], fixed: false, skipped: null, checks: null, reverted: [] };

export type VisualCheckResult = {
  shots: Screenshot[];
  /** Problems the browser noticed in the final screenshots (missing files, script errors, sideways scrolling). */
  problems: string[];
  /** True when the builder fixed something it saw. */
  fixed: boolean;
  /** Why there are no screenshots, if there aren't. */
  skipped: string | null;
  checks: CheckResult[] | null;
  reverted: string[];
};

/**
 * Takes screenshots of the built pages (desktop and mobile) and shows them to
 * the builder, which fixes visible defects within the change's scope. If it
 * changed anything, the checks run again and fresh screenshots are taken for
 * the merge request. One round only. A missing browser never fails the run.
 */
export async function visualCheck(
  mastra: Mastra,
  siteDir: string,
  routes: string[],
  options: { change: string; requestContext?: RequestContext; allowedProtected?: string[]; fast?: boolean; progress?: ProgressWriter; signal?: AbortSignal },
): Promise<VisualCheckResult> {
  const none = { shots: [], problems: [], fixed: false, checks: null, reverted: [] };
  if (process.env.FACTORY_VISUAL_CHECK?.trim().toLowerCase() === 'false') return { ...none, skipped: 'Screenshots are turned off (FACTORY_VISUAL_CHECK=false).' };
  let first;
  try {
    await reportProgress(options.progress, `Taking screenshots of ${routes.length === 1 ? 'the page' : `${routes.length} pages`}`);
    first = await screenshotBuiltSite(siteDir, routes, screenshotDir(siteDir));
  } catch (error) {
    return { ...none, skipped: `No screenshots: ${(error as Error).message}` };
  }
  if (first.shots.length === 0) return { ...none, problems: first.problems, skipped: 'No screenshots: none of the pages could be opened.' };

  const before = await changesFingerprint(siteDir);
  await runBuilder(
    mastra,
    siteDir,
    `Screenshots of the built pages are attached (desktop 1280px and mobile 390px wide, with reduced motion). Check them against the change you just made:

${options.change}

${first.problems.length ? `The browser also noticed:\n${first.problems.map(problem => `- ${problem}`).join('\n')}\n\n` : ''}Fix only clear defects: broken or overlapping layout, text that's cut off or hard to read, missing or distorted images, sideways scrolling on mobile, or something that plainly doesn't match the change. No taste changes and nothing outside the change's scope. If you change anything, run \`npm run check\` and \`npm run build\` again. If everything looks right, change nothing and reply "Looks right".`,
    {
      requestContext: options.requestContext,
      // At most 10 screenshots (5 pages, 2 widths), so the 20-image limit applies.
      images: first.shots.map(shot => ({ label: shot.label, path: shot.path })),
      progress: options.progress,
      signal: options.signal,
    },
  );
  const reverted = await revertUnapprovedProtectedChanges(siteDir, options.allowedProtected);
  if ((await changesFingerprint(siteDir)) === before) return { ...none, shots: first.shots, problems: first.problems, skipped: null, reverted };

  const verified = await verifyWithFixes(mastra, siteDir, { ...options, maxFixRounds: 1 });
  let final;
  try {
    await reportProgress(options.progress, 'Taking screenshots again after the fixes');
    final = await screenshotBuiltSite(siteDir, routes, screenshotDir(siteDir));
  } catch (error) {
    return { ...none, fixed: true, checks: verified.checks, reverted: [...reverted, ...verified.reverted], skipped: `No screenshots after the fix: ${(error as Error).message}` };
  }
  return { shots: final.shots, problems: final.problems, fixed: true, skipped: null, checks: verified.checks, reverted: [...reverted, ...verified.reverted] };
}

/**
 * Uploads screenshots to the GitLab project and returns a Markdown section for
 * the merge request (desktop and mobile side by side per page). Upload
 * failures leave the screenshots out rather than failing the run.
 */
export async function screenshotsMarkdown(work: WorkCopy, result: VisualCheckResult): Promise<{ markdown: string; note: string | null }> {
  if (result.shots.length === 0) return { markdown: '', note: result.skipped };
  try {
    const uploaded = new Map<string, string>();
    for (const shot of result.shots) {
      const upload = await work.gitlab.uploadFile(work.project.id, basename(shot.path), readFileSync(shot.path));
      uploaded.set(shot.path, upload.url);
    }
    const routes = [...new Set(result.shots.map(shot => shot.route))];
    const rows = routes.map(route => {
      const cell = (viewport: string) => {
        const shot = result.shots.find(item => item.route === route && item.viewport === viewport);
        return shot ? `<img src="${uploaded.get(shot.path)}" alt="${route} ${viewport}" width="${viewport === 'mobile' ? 160 : 420}">` : '';
      };
      return `| \`${route}\` | ${cell('desktop')} | ${cell('mobile')} |`;
    });
    const problems = result.problems.length ? `\n\nThe browser noticed:\n${result.problems.map(problem => `- ${problem}`).join('\n')}` : '';
    return {
      markdown: `<details><summary>Screenshots${result.fixed ? ' (after the builder fixed what it saw)' : ''}</summary>\n\n| Page | Desktop | Mobile |\n|---|---|---|\n${rows.join('\n')}${problems}\n\n</details>`,
      note: null,
    };
  } catch (error) {
    return { markdown: '', note: `Screenshots couldn't be added to the merge request: ${(error as Error).message}` };
  }
}
