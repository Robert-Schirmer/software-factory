import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { GitLabClient, GitLabMergeRequestDiff } from '../integrations/gitlab';
import { runCommand } from './process';

/**
 * Security review of any GitLab merge request the factory can see, on request
 * in chat (never automatic). Everything is read through the GitLab API (diffs,
 * and file contents at the MR's head commit), so it works for any repository and
 * target branch without cloning. The security-auditor agent (no tools,
 * read-only by construction) judges it; the result goes to the chat and the MR.
 * Infrastructure changes get the closest look.
 */

const MAX_DIFF_CHARS = 120_000;
const MAX_FILE_CHARS = 20_000;
const MAX_FILES_TOTAL_CHARS = 150_000;

/** Files that define infrastructure, deployment or permissions. */
const INFRA_PATTERNS: RegExp[] = [
  /(^|\/)infra\//,
  /(^|\/)(cdk|cdk\.context)\.json$/,
  /\.tf(vars)?$/,
  /(^|\/)terraform\//,
  /(^|\/)(cloudformation|cfn)\//,
  /\.(template|cfn)\.(json|ya?ml)$/,
  /(^|\/)(iam|policies?)\/.*\.(json|ya?ml)$/,
  /(^|\/)[^/]*(policy|role)[^/]*\.json$/i,
  /(^|\/)\.gitlab-ci\.ya?ml$/,
  /(^|\/)\.gitlab\//,
  /(^|\/)\.github\/workflows\//,
  /(^|\/)scripts\/[^/]*deploy[^/]*$/i,
  /(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml)$/,
  /(^|\/)(k8s|kubernetes|helm|charts)\//,
  /(^|\/)serverless\.ya?ml$/,
];

export function isInfraPath(path: string): boolean {
  return INFRA_PATTERNS.some(pattern => pattern.test(path));
}

const DEPENDENCY_FILES = new Set(['package.json', 'package-lock.json']);

export type ReviewInput = {
  headSha: string;
  changedFiles: string[];
  infraFiles: string[];
  diff: string;
  fileContents: { path: string; content: string; infra: boolean }[];
  allFiles: string[];
  agentsMd: string | null;
  dependencies: string;
  truncated: boolean;
};

function fileDiff(entry: GitLabMergeRequestDiff): string {
  const header = entry.new_file
    ? `new file ${entry.new_path}`
    : entry.deleted_file
      ? `deleted file ${entry.old_path}`
      : entry.renamed_file
        ? `renamed ${entry.old_path} -> ${entry.new_path}`
        : `modified ${entry.new_path}`;
  return `--- ${header}${isInfraPath(entry.new_path) ? ' [INFRASTRUCTURE]' : ''}\n${entry.diff || '(no text diff: binary or too large)'}`;
}

/** Collects what a merge request changes, through the GitLab API. */
export async function collectReviewInput(
  gitlab: GitLabClient,
  projectId: number,
  mr: { iid: number; sha: string },
  runAudit: (packageJson: string, packageLock: string | null) => Promise<string> = dependencyAudit,
): Promise<ReviewInput> {
  const diffs = await gitlab.mergeRequestDiffs(projectId, mr.iid);
  const changedFiles = diffs.map(entry => entry.new_path);
  const infraFiles = changedFiles.filter(isInfraPath);
  let truncated = false;

  // Infrastructure first, so it's never the part that gets cut.
  const ordered = [...diffs].sort((a, b) => Number(isInfraPath(b.new_path)) - Number(isInfraPath(a.new_path)));
  let diff = ordered.map(fileDiff).join('\n\n');
  if (diff.length > MAX_DIFF_CHARS) {
    diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff truncated)`;
    truncated = true;
  }

  const fileContents: ReviewInput['fileContents'] = [];
  let total = 0;
  for (const entry of ordered.filter(candidate => !candidate.deleted_file && !candidate.generated_file)) {
    let content = await gitlab.getFile(projectId, entry.new_path, mr.sha).catch(() => null);
    if (content === null || content.includes('\u0000')) continue;
    if (content.length > MAX_FILE_CHARS) {
      content = `${content.slice(0, MAX_FILE_CHARS)}\n… (file truncated)`;
      truncated = true;
    }
    if (total + content.length > MAX_FILES_TOTAL_CHARS) {
      truncated = true;
      break;
    }
    total += content.length;
    fileContents.push({ path: entry.new_path, content, infra: isInfraPath(entry.new_path) });
  }

  let dependencies = 'Dependencies unchanged by this merge request; npm audit not run.';
  if (changedFiles.some(path => DEPENDENCY_FILES.has(path))) {
    const packageJson = await gitlab.getFile(projectId, 'package.json', mr.sha).catch(() => null);
    const packageLock = await gitlab.getFile(projectId, 'package-lock.json', mr.sha).catch(() => null);
    dependencies = packageJson ? await runAudit(packageJson, packageLock) : 'No package.json at the root; npm audit not run.';
  }

  return {
    headSha: mr.sha,
    changedFiles,
    infraFiles,
    diff,
    fileContents,
    allFiles: await gitlab.listAllFiles(projectId, mr.sha).catch(() => []),
    agentsMd: await gitlab.getFile(projectId, 'AGENTS.md', mr.sha).catch(() => null),
    dependencies,
    truncated,
  };
}

/** Known advisories for the locked dependencies, from the MR's lockfile. Installs nothing. */
export async function dependencyAudit(packageJson: string, packageLock: string | null): Promise<string> {
  if (!packageLock) return 'No package-lock.json; npm audit needs a lockfile, so advisories were not checked.';
  const dir = mkdtempSync(join(tmpdir(), 'factory-audit-'));
  try {
    writeFileSync(join(dir, 'package.json'), packageJson);
    writeFileSync(join(dir, 'package-lock.json'), packageLock);
    const result = await runCommand('npm', ['audit', '--json', '--package-lock-only'], {
      cwd: dir,
      timeoutMs: 120_000,
      env: { HOME: process.env.HOME ?? tmpdir(), npm_config_update_notifier: 'false' },
    });
    return summarizeNpmAudit(result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function summarizeNpmAudit(json: string): string {
  try {
    const report = JSON.parse(json) as {
      metadata?: { vulnerabilities?: Record<string, number> };
      vulnerabilities?: Record<string, { severity: string; isDirect?: boolean; via?: (string | { title?: string })[]; fixAvailable?: unknown }>;
    };
    const counts = report.metadata?.vulnerabilities ?? {};
    const total = Object.entries(counts)
      .filter(([key]) => key !== 'total')
      .reduce((sum, [, count]) => sum + count, 0);
    if (!total) return 'npm audit: no known vulnerabilities in the locked dependencies.';
    const lines = Object.entries(report.vulnerabilities ?? {})
      .slice(0, 30)
      .map(([name, info]) => {
        const titles = (info.via ?? []).map(via => (typeof via === 'string' ? via : via.title)).filter(Boolean).slice(0, 2);
        return `- ${name} (${info.severity}${info.isDirect ? ', direct' : ''}${info.fixAvailable ? ', fix available' : ''})${titles.length ? `: ${titles.join('; ')}` : ''}`;
      });
    const bySeverity = ['critical', 'high', 'moderate', 'low'].filter(level => counts[level]).map(level => `${counts[level]} ${level}`);
    return `npm audit: ${bySeverity.join(', ')}.\n${lines.join('\n')}`;
  } catch {
    return 'npm audit could not be run or read; dependency advisories were not checked.';
  }
}

/** Builds the auditor's prompt: infrastructure changes first, in full. */
export function reviewPrompt(input: ReviewInput, mr: { iid: number; title: string; targetBranch: string }, projectPath: string): string {
  return `Review merge request !${mr.iid} "${mr.title}" on ${projectPath} (into ${mr.targetBranch}) for security problems.

${reviewMaterial(input)}`;
}

/** What a reviewer sees of a merge request: infrastructure changes first and in full, the diff, changed files, dependencies, the file list. */
export function reviewMaterial(input: ReviewInput): string {
  const infraContents = input.fileContents.filter(file => file.infra);
  const otherContents = input.fileContents.filter(file => !file.infra);
  const section = (files: ReviewInput['fileContents']) => files.map(file => `### ${file.path}\n\`\`\`\n${file.content}\n\`\`\``).join('\n\n');
  return `## Infrastructure changes (review these line by line)
${input.infraFiles.length ? `${input.infraFiles.map(path => `- ${path}`).join('\n')}\n\n${section(infraContents) || '(contents unavailable; use the diff)'}` : 'None. This merge request changes no infrastructure, pipeline or deployment files.'}

## All changed files
${input.changedFiles.join('\n')}

## Diff (infrastructure first)
\`\`\`diff
${input.diff}
\`\`\`

## Full content of the other changed files
${section(otherContents) || '(none)'}

## Dependency advisories
${input.dependencies}

## All files in the repository
${input.allFiles.join('\n') || '(unavailable)'}
${input.agentsMd ? `\n## The repository's AGENTS.md (conventions and protected files)\n${input.agentsMd}` : ''}${input.truncated ? '\n\nNote: this change is large and parts were truncated; say so if it limits your review.' : ''}`;
}

/** The auditor's answer. Flat on purpose, so it converts cleanly to structured output. */
export const SecurityReviewSchema = z.object({
  verdict: z.enum(['no-issues', 'issues', 'blocking']).describe('blocking: must be fixed before merging. issues: worth fixing. no-issues: nothing found.'),
  summary: z.string().describe('Two or three plain sentences for the person who asked, mentioning infrastructure changes if there are any'),
  findings: z.array(
    z.object({
      area: z.enum(['infrastructure', 'pipeline', 'secrets', 'dependencies', 'code', 'content']),
      severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
      title: z.string().describe('Short, e.g. "Bucket policy allows public writes"'),
      file: z.string().describe('Repo-relative path, or "(dependencies)" / "(general)"'),
      line: z.number().int().nullable().describe('Line in the changed file, if known'),
      detail: z.string().describe('What the problem is and why it matters'),
      recommendation: z.string().describe('Concrete fix'),
    }),
  ),
});
export type SecurityReview = z.infer<typeof SecurityReviewSchema>;
type Finding = SecurityReview['findings'][number];

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'] as const;
const VERDICT_LABEL: Record<SecurityReview['verdict'], string> = {
  'no-issues': '✅ No issues found',
  issues: '⚠️ Issues worth fixing',
  blocking: '⛔ Fix before merging',
};
const INFRA_AREAS = new Set<Finding['area']>(['infrastructure', 'pipeline']);

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}

const findingLine = (finding: Finding) => {
  const where = finding.line ? `\`${finding.file}\` line ${finding.line}` : `\`${finding.file}\``;
  return `- **${finding.severity.toUpperCase()}: ${finding.title}** (${where}): ${finding.detail} *Fix:* ${finding.recommendation}`;
};

/** Markdown for the chat and the MR comment: verdict, infrastructure findings first, then the rest. */
export function formatSecurityReview(
  review: SecurityReview,
  context: { headSha: string; requestedBy: string | null; truncated: boolean; infraFiles: string[] },
  options: { heading?: string; footer?: boolean } = {},
): string {
  const lines = [options.heading ?? '### 🔒 Security review', '', `**${VERDICT_LABEL[review.verdict]}**: ${review.summary}`];
  const infra = sortFindings(review.findings.filter(finding => INFRA_AREAS.has(finding.area)));
  const other = sortFindings(review.findings.filter(finding => !INFRA_AREAS.has(finding.area)));
  if (context.infraFiles.length) {
    lines.push('', `**🏗️ Infrastructure and pipeline** (${context.infraFiles.length} file${context.infraFiles.length === 1 ? '' : 's'} changed)`);
    lines.push(...(infra.length ? infra.map(findingLine) : ['- No problems found in the infrastructure changes.']));
  } else if (infra.length) {
    lines.push('', '**🏗️ Infrastructure and pipeline**', ...infra.map(findingLine));
  }
  if (other.length) lines.push('', context.infraFiles.length || infra.length ? '**Other findings**' : '**Findings**', ...other.map(findingLine));
  if (options.footer === false) return lines.join('\n');
  lines.push(
    '',
    `<sub>Reviewed commit ${context.headSha.slice(0, 8)} by the Software Factory security auditor${context.requestedBy ? `, requested by ${context.requestedBy}` : ''}. Automated review: it complements, not replaces, a human reviewer.${context.truncated ? ' Large change: parts of the diff were not reviewed.' : ''}</sub>`,
  );
  return lines.join('\n');
}
