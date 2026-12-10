import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitLabJob, GitLabPipeline } from '../integrations/gitlab';
import { HttpError } from '../integrations/http';
import { type ChangeReview, type CiResult, formatMergeRequestReview, logTail, needsSecurityReview, rateReview, startChecks, waitForChecks } from './review';
import type { SecurityReview } from './security';

const pipeline = (id: number, status: string, extra: Partial<GitLabPipeline> = {}): GitLabPipeline => ({
  id,
  status,
  ref: 'factory/faq',
  sha: 'abc12345',
  web_url: `https://gitlab.com/g/p/-/pipelines/${id}`,
  created_at: '',
  updated_at: '',
  ...extra,
});

function fakeGitLab(options: { existing?: GitLabPipeline[]; branchError?: HttpError; mrError?: HttpError; statuses?: string[]; jobs?: GitLabJob[]; jobsFor?: Record<number, GitLabJob[]>; failureReason?: string | null } = {}) {
  const calls: string[] = [];
  const statuses = [...(options.statuses ?? ['success'])];
  const gitlab = {
    async pipelinesForCommit() {
      calls.push('list');
      return options.existing ?? [];
    },
    async createBranchPipeline(_projectId: number, ref: string) {
      calls.push(`branch:${ref}`);
      if (options.branchError) throw options.branchError;
      return pipeline(10, 'created');
    },
    async createMergeRequestPipeline(_projectId: number, iid: number) {
      calls.push(`mr:${iid}`);
      if (options.mrError) throw options.mrError;
      return pipeline(11, 'created', { ref: 'refs/merge-requests/4/head' });
    },
    async getPipeline(_projectId: number, id: number) {
      calls.push(`get:${id}`);
      return pipeline(id, statuses.length > 1 ? statuses.shift()! : statuses[0]!);
    },
    async pipelineJobs(_projectId: number, id: number) {
      return options.jobsFor?.[id] ?? options.jobs ?? [];
    },
    async pipelineFailureReason() {
      return options.failureReason ?? null;
    },
    async jobLog() {
      return '\u001b[32;1m$ npm run build\u001b[0;m\nsection_start:1:build_script\r\u001b[0Kerror TS2304: Cannot find name "x".\nERROR: Job failed: exit code 1\n';
    },
  };
  return { gitlab, calls };
}

const mr = { projectId: 1, iid: 4, sourceBranch: 'factory/faq', defaultBranch: 'main', sha: 'abc12345', fromFork: false };
const conflict = (detail: string) => new HttpError('GitLab', 400, '/pipeline', detail);

describe('startChecks', () => {
  it('reuses a pipeline that already ran on the commit, instead of running CI again', async () => {
    const { gitlab, calls } = fakeGitLab({ existing: [pipeline(7, 'success')] });
    expect(await startChecks(gitlab, mr)).toMatchObject({ state: 'reused', pipelineId: 7 });
    expect(calls).toEqual(['list']);
  });

  it('runs CI again when asked, or when the earlier run was canceled', async () => {
    const rerun = fakeGitLab({ existing: [pipeline(7, 'failed')] });
    expect(await startChecks(rerun.gitlab, mr, { rerun: true })).toMatchObject({ state: 'started', pipelineId: 10 });
    const canceled = fakeGitLab({ existing: [pipeline(7, 'canceled')] });
    expect(await startChecks(canceled.gitlab, mr)).toMatchObject({ state: 'started', pipelineId: 10 });
    expect(canceled.calls).toEqual(['list', 'branch:factory/faq']);
  });

  it('falls back to a merge request pipeline when branch pipelines are filtered out', async () => {
    const { gitlab, calls } = fakeGitLab({ branchError: conflict('Pipeline filtered out by workflow rules.') });
    expect(await startChecks(gitlab, mr)).toMatchObject({ state: 'started', pipelineId: 11 });
    expect(calls).toEqual(['list', 'branch:factory/faq', 'mr:4']);
  });

  it('explains when GitLab starts neither', async () => {
    const { gitlab } = fakeGitLab({ branchError: conflict('filtered out'), mrError: conflict('No stages / jobs for this pipeline.') });
    const start = await startChecks(gitlab, mr);
    expect(start.state).toBe('not-run');
    expect(start.state === 'not-run' && start.reason).toMatch(/filtered out; No stages.*workflow rules/);
  });

  it("runs CI instead of reusing a pipeline that failed before any job ran (for example, an unverified account's push)", async () => {
    const check: GitLabJob = { id: 1, name: 'check', stage: 'check', status: 'failed', web_url: '' };
    const noJobs = fakeGitLab({ existing: [pipeline(7, 'failed')], jobsFor: { 7: [] } });
    expect(await startChecks(noJobs.gitlab, mr)).toMatchObject({ state: 'started', pipelineId: 10 });
    const realFailure = fakeGitLab({ existing: [pipeline(7, 'failed')], jobsFor: { 7: [check] } });
    expect(await startChecks(realFailure.gitlab, mr)).toMatchObject({ state: 'reused', pipelineId: 7 });
  });

  it('never runs CI on the default branch (it deploys) or for forks', async () => {
    const main = fakeGitLab();
    expect((await startChecks(main.gitlab, { ...mr, sourceBranch: 'main' })).state).toBe('not-run');
    expect((await startChecks(main.gitlab, { ...mr, fromFork: true })).state).toBe('not-run');
    expect(main.calls).toEqual([]);
  });

  it('says so when the account may not run pipelines', async () => {
    const { gitlab } = fakeGitLab({ branchError: new HttpError('GitLab', 403, '/pipeline', 'Forbidden') });
    expect(await startChecks(gitlab, mr)).toMatchObject({ state: 'not-run', reason: expect.stringMatching(/isn't allowed/) });
  });
});

describe('waitForChecks', () => {
  const fast = { timeoutMs: 60_000, intervalMs: 1, sleep: async () => undefined };

  it('waits until the pipeline finishes', async () => {
    const { gitlab, calls } = fakeGitLab({ statuses: ['pending', 'running', 'success'] });
    const result = await waitForChecks(gitlab, 1, { state: 'started', pipelineId: 10, webUrl: '', sha: 'abc12345', status: 'created' }, fast);
    expect(result).toMatchObject({ state: 'passed', reused: false, failedJobs: [] });
    expect(calls.filter(call => call.startsWith('get'))).toHaveLength(3);
  });

  it('collects failed jobs and the end of their logs (without color codes); allowed failures are ignored', async () => {
    const jobs: GitLabJob[] = [
      { id: 1, name: 'check', stage: 'check', status: 'failed', web_url: 'https://gitlab.com/j/1' },
      { id: 2, name: 'lint', stage: 'check', status: 'failed', web_url: 'https://gitlab.com/j/2', allow_failure: true },
    ];
    const { gitlab } = fakeGitLab({ statuses: ['failed'], jobs });
    const result = await waitForChecks(gitlab, 1, { state: 'reused', pipelineId: 7, webUrl: '', sha: 'abc12345', status: 'failed' }, fast);
    expect(result.state).toBe('failed');
    expect(result.reused).toBe(true);
    expect(result.failedJobs.map(job => job.name)).toEqual(['check']);
    expect(result.failedJobs[0]!.logTail).toContain('error TS2304');
    expect(result.failedJobs[0]!.logTail).not.toMatch(/\u001b|section_start/);
  });

  it('explains a pipeline GitLab stopped before any job ran', async () => {
    const { gitlab } = fakeGitLab({ statuses: ['failed'], jobs: [], failureReason: 'The pipeline failed due to the user not being verified.' });
    const result = await waitForChecks(gitlab, 1, { state: 'started', pipelineId: 10, webUrl: '', sha: 'abc12345', status: 'created' }, fast);
    expect(result).toMatchObject({ state: 'failed', failedJobs: [] });
    expect(result.note).toMatch(/^The pipeline failed due to the user not being verified\. GitLab\.com only runs pipelines for accounts that have verified/);
    const unknown = fakeGitLab({ statuses: ['failed'], jobs: [] });
    const silent = await waitForChecks(unknown.gitlab, 1, { state: 'started', pipelineId: 10, webUrl: '', sha: 'abc12345', status: 'created' }, fast);
    expect(silent.note).toBe('GitLab stopped the pipeline before any job ran, and gave no reason.');
  });

  it('gives up after the timeout and reports it as still running', async () => {
    let clock = 0;
    const { gitlab } = fakeGitLab({ statuses: ['running'] });
    const result = await waitForChecks(gitlab, 1, { state: 'started', pipelineId: 10, webUrl: '', sha: 'abc12345', status: 'created' }, {
      timeoutMs: 20 * 60_000,
      intervalMs: 15_000,
      sleep: async ms => void (clock += ms),
      now: () => clock,
    });
    expect(result).toMatchObject({ state: 'running', note: 'Still running after 20 minutes.' });
  });

  it('passes on why CI did not run', async () => {
    const { gitlab } = fakeGitLab();
    expect(await waitForChecks(gitlab, 1, { state: 'not-run', reason: 'From a fork.' }, fast)).toMatchObject({ state: 'not-run', note: 'From a fork.' });
  });

  it('keeps only the last lines of long logs', () => {
    const log = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    expect(logTail(log, 3)).toBe('line 197\nline 198\nline 199');
  });
});

const changes = (overrides: Partial<ChangeReview['changes'][number]>[] = [{}], risk: ChangeReview['risk'] = 'low'): ChangeReview => ({
  summary: 'Adds an FAQ page.',
  risk,
  riskReason: 'New content only.',
  changes: overrides.map(override => ({
    title: 'New FAQ page',
    description: 'Adds /faq with six questions.',
    files: ['src/pages/faq.astro'],
    ...override,
  })),
});
const security = (severities: SecurityReview['findings'][number]['severity'][] = []): SecurityReview => ({
  verdict: severities.length ? 'issues' : 'no-issues',
  summary: 'Looks fine.',
  findings: severities.map(severity => ({
    area: 'code' as const,
    severity,
    title: `A ${severity} problem`,
    file: 'src/pages/faq.astro',
    line: null,
    detail: 'Detail.',
    recommendation: 'Fix.',
  })),
});

describe('rateReview', () => {
  it("uses the reviewer's overall rating when nothing else applies", () => {
    const rated = rateReview(changes([{}, { title: 'Nav', files: ['src/components/Nav.astro'] }], 'medium'), [], null);
    expect(rated).toMatchObject({ risk: 'medium', riskReasons: ['New content only.'] });
    expect(rated.changes.map(change => change.title)).toEqual(['New FAQ page', 'Nav']);
  });

  it('makes any infrastructure change high risk, whatever the reviewer said, and flags those changes', () => {
    const rated = rateReview(changes([{}, { title: 'Bucket tweak', files: ['infra/app.ts'] }], 'low'), ['infra/app.ts', '.gitlab-ci.yml'], null);
    expect(rated.risk).toBe('high');
    expect(rated.changes[0]).toMatchObject({ title: 'Bucket tweak', infrastructure: true });
    // Infrastructure files the reviewer didn't mention get their own flagged entry.
    expect(rated.changes.find(change => change.files.includes('.gitlab-ci.yml'))).toMatchObject({ infrastructure: true });
    expect(rated.changes.find(change => change.title === 'New FAQ page')).toMatchObject({ infrastructure: false });
    // The reviewer's "low" reason doesn't explain a high rating, so it's left out.
    expect(rated.riskReasons).toEqual([expect.stringMatching(/`infra\/app.ts`, `.gitlab-ci.yml`/)]);
  });

  it('raises the risk for security findings', () => {
    expect(rateReview(changes(), [], security(['high'])).risk).toBe('high');
    expect(rateReview(changes(), [], security(['medium']))).toMatchObject({ risk: 'medium', riskReasons: ['Security findings of medium severity.'] });
    expect(rateReview(changes(), [], security(['low'])).risk).toBe('low');
  });
});

describe('needsSecurityReview', () => {
  it('runs the security auditor only for high risk, or when asked', () => {
    expect(needsSecurityReview(rateReview(changes([{}], 'low'), [], null), false)).toBe(false);
    expect(needsSecurityReview(rateReview(changes([{}], 'medium'), [], null), false)).toBe(false);
    expect(needsSecurityReview(rateReview(changes([{}], 'medium'), [], null), true)).toBe(true);
    expect(needsSecurityReview(rateReview(changes([{}], 'high'), [], null), false)).toBe(true);
    // Infrastructure is always high, whatever the reviewer said, so it's always audited.
    expect(needsSecurityReview(rateReview(changes([{ files: ['infra/app.ts'] }], 'low'), ['infra/app.ts'], null), false)).toBe(true);
  });
});

describe('formatMergeRequestReview', () => {
  const context = { headSha: 'abc12345ffff', requestedBy: 'Alice', truncated: false, infraFiles: ['infra/app.ts'] };
  const failed: CiResult = {
    state: 'failed',
    webUrl: 'https://gitlab.com/g/p/-/pipelines/10',
    sha: 'abc12345ffff',
    reused: false,
    failedJobs: [{ name: 'check', stage: 'check', webUrl: 'https://gitlab.com/j/1', logTail: 'error TS2304' }],
    note: null,
  };

  it('leads with the risk and the CI result, then the changes, logs and security', () => {
    const rated = rateReview(changes([{ files: ['infra/app.ts'] }]), ['infra/app.ts'], security(['low']));
    const markdown = formatMergeRequestReview(rated, security(['low']), failed, context);
    expect(markdown).toMatch(/^### 🔎 Merge request review\n\n\*\*Risk: 🔴 High\*\*/);
    expect(markdown).toContain('**CI:** ❌ Failed: `check` ([pipeline](https://gitlab.com/g/p/-/pipelines/10))');
    expect(markdown).toContain('<summary>End of the <code>check</code> log</summary>');
    expect(markdown).toContain('**🔒 Security**');
    expect(markdown).toContain('requested by Alice');
    expect(markdown.indexOf('- 🏗️ **New FAQ page**')).toBeLessThan(markdown.indexOf('**🔒 Security**'));
    expect(markdown).not.toContain('**Changes**');
    expect(markdown).toContain('- 🏗️ **New FAQ page**');
  });

  it('says when CI ran on a different commit than the one reviewed', () => {
    const markdown = formatMergeRequestReview(rateReview(changes(), [], null), null, { ...failed, sha: 'ffff0000aaaa' }, context);
    expect(markdown).toContain('CI ran on ffff0000, not the reviewed commit abc12345');
  });

  it('says when the security review was skipped for a low risk change', () => {
    const markdown = formatMergeRequestReview(rateReview(changes(), [], null), null, failed, context);
    expect(markdown).toContain('**🔒 Security:** skipped (only high risk merge requests are checked');
  });
});

describe('site template CI', () => {
  const ci = readFileSync(join(import.meta.dirname, '../../../templates/astro-site/.gitlab-ci.yml'), 'utf8');

  it("doesn't run on every push to a branch or merge request", () => {
    expect(ci).not.toContain('merge_request_event');
    expect(ci).toContain('$CI_COMMIT_BRANCH && ($CI_PIPELINE_SOURCE == "api" || $CI_PIPELINE_SOURCE == "web")');
  });

  it('runs checks as a separate job on branches only; on main, the deploy job checks before deploying', () => {
    expect(ci).toMatch(/check:\n  stage: check\n  rules:\n    - if: \$CI_COMMIT_BRANCH != \$CI_DEFAULT_BRANCH/);
    const deploy = ci.slice(ci.indexOf('\ndeploy:'));
    expect(deploy.indexOf('npm run check')).toBeGreaterThan(-1);
    expect(deploy.indexOf('npm run check')).toBeLessThan(deploy.indexOf('./scripts/deploy.sh'));
    expect(deploy).not.toContain('npm run test');
  });

  it('never deploys from pipelines the factory starts', () => {
    expect(ci).toContain('$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH && $CI_PIPELINE_SOURCE != "api"');
  });
});
