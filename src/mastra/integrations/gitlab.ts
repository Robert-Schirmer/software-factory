import type { GitLabConfig } from '../config';
import { type FetchLike, HttpError, getJson, getText, postJson, putJson } from './http';

/** GitLab access levels (https://docs.gitlab.com/api/access_requests/#valid-access-levels). */
export const AccessLevel = { NoAccess: 0, Developer: 30, Maintainer: 40, Owner: 50, Admin: 60 } as const;

export type GitLabProject = {
  id: number;
  name: string;
  description?: string | null;
  path_with_namespace: string;
  web_url: string;
  http_url_to_repo: string;
  last_activity_at?: string;
  default_branch: string | null;
  empty_repo: boolean;
  namespace: { id: number; full_path: string };
  permissions?: {
    project_access: { access_level: number } | null;
    group_access: { access_level: number } | null;
  };
};

export type GitLabProtectedBranch = {
  name: string;
  push_access_levels: { access_level: number }[];
  merge_access_levels: { access_level: number }[];
};

export type GitLabTreeEntry = { name: string; path: string; type: 'blob' | 'tree' };

export type GitLabMergeRequest = {
  iid: number;
  title: string;
  description?: string | null;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  web_url: string;
  source_branch: string;
  target_branch: string;
  source_project_id?: number;
  target_project_id?: number;
  sha?: string;
  author: { username: string; name: string };
  labels: string[];
  created_at: string;
  merged_at?: string | null;
  detailed_merge_status?: string;
  has_conflicts?: boolean;
  user_notes_count?: number;
};

export type GitLabMergeRequestDiff = {
  old_path: string;
  new_path: string;
  diff: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
  generated_file?: boolean | null;
};

export type GitLabNote = {
  id: number;
  body: string;
  author: { username: string; name: string };
  created_at: string;
  /** GitLab's own activity notes ("added 1 commit", "approved this merge request"). */
  system: boolean;
  type?: string | null;
  resolvable?: boolean;
  resolved?: boolean;
  position?: { new_path?: string | null; old_path?: string | null; new_line?: number | null } | null;
};

export type GitLabCommit = { id: string; short_id: string; title: string; author_name: string; created_at: string; web_url: string };

export type GitLabPipeline = { id: number; status: string; ref: string; sha: string; web_url: string; created_at: string; updated_at: string; source?: string };

export type GitLabJob = { id: number; name: string; stage: string; status: string; web_url: string; allow_failure?: boolean };

export type GitLabDeployment = {
  id: number;
  status: string;
  sha: string;
  created_at: string;
  updated_at: string;
  user?: { username: string; name: string } | null;
  deployable?: { id: number; status: string; web_url: string; pipeline?: { id: number; web_url: string } } | null;
  environment?: { name: string; external_url?: string | null } | null;
};

/** Branches the factory pushes start with this prefix, so its MRs are recognizable. */
export const FACTORY_BRANCH_PREFIX = 'factory/';
export const FACTORY_MR_LABEL = 'factory';

export type ProjectReadiness = {
  ready: boolean;
  project: GitLabProject | null;
  /** Human-readable problems, each with what to fix in GitLab. */
  problems: string[];
};

/**
 * Thin read-only GitLab REST v4 client. Phase 0 covers checking a human-created
 * project before the factory uses it. Writes (branches, MRs, comments) arrive in
 * Phase 3 and stay in workflow step code, never in agent tools.
 */
export function createGitLabClient(config: GitLabConfig, fetchImpl: FetchLike = fetch) {
  const baseUrl = `${config.url.replace(/\/+$/, '')}/api/v4`;
  const get = <T>(path: string) => getJson<T>(fetchImpl, 'GitLab', baseUrl, path, { 'PRIVATE-TOKEN': config.token });
  const project = (pathOrId: string | number) => `/projects/${encodeURIComponent(String(pathOrId))}`;

  async function getProjectOrNull(pathOrId: string | number): Promise<GitLabProject | null> {
    try {
      return await get<GitLabProject>(project(pathOrId));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  async function getProtectedBranchOrNull(projectId: number, branch: string): Promise<GitLabProtectedBranch | null> {
    try {
      return await get<GitLabProtectedBranch>(`${project(projectId)}/protected_branches/${encodeURIComponent(branch)}`);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  const post = <T>(path: string, body: unknown) => postJson<T>(fetchImpl, 'GitLab', baseUrl, path, { 'PRIVATE-TOKEN': config.token }, body);

  function listTree(projectId: number, ref: string): Promise<GitLabTreeEntry[]> {
    return get<GitLabTreeEntry[]>(`${project(projectId)}/repository/tree?ref=${encodeURIComponent(ref)}&per_page=100`);
  }

  return {
    getProject: getProjectOrNull,
    getProtectedBranch: getProtectedBranchOrNull,
    listTree,

    /** Projects in the factory's group (including subgroups), most recently active first. */
    listGroupProjects(): Promise<GitLabProject[]> {
      return get<GitLabProject[]>(
        `/groups/${encodeURIComponent(config.groupId)}/projects?include_subgroups=true&archived=false&order_by=last_activity_at&per_page=100`,
      );
    },

    /** Raw file content on a ref, or null if the file doesn't exist. */
    async getFile(projectId: number, path: string, ref = 'main'): Promise<string | null> {
      try {
        return await getText(fetchImpl, 'GitLab', baseUrl, `${project(projectId)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`, {
          'PRIVATE-TOKEN': config.token,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    },

    /** Commits in `to` that aren't in `from`, oldest first (GitLab compare API). */
    async compare(projectId: number, from: string, to: string): Promise<GitLabCommit[]> {
      const result = await get<{ commits: GitLabCommit[] }>(
        `${project(projectId)}/repository/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=false`,
      );
      return result.commits;
    },

    listOpenMergeRequests(projectId: number): Promise<GitLabMergeRequest[]> {
      return get<GitLabMergeRequest[]>(`${project(projectId)}/merge_requests?state=opened&order_by=created_at&per_page=50`);
    },

    createMergeRequest(
      projectId: number,
      mr: { sourceBranch: string; title: string; description: string; labels: string[] },
    ): Promise<GitLabMergeRequest> {
      return post<GitLabMergeRequest>(`${project(projectId)}/merge_requests`, {
        source_branch: mr.sourceBranch,
        target_branch: 'main',
        title: mr.title,
        description: mr.description,
        labels: mr.labels.join(','),
        remove_source_branch: true,
      });
    },

    getMergeRequest(projectId: number, iid: number): Promise<GitLabMergeRequest> {
      return get<GitLabMergeRequest>(`${project(projectId)}/merge_requests/${iid}`);
    },

    updateMergeRequest(projectId: number, iid: number, changes: { title?: string; description?: string }): Promise<GitLabMergeRequest> {
      return putJson<GitLabMergeRequest>(fetchImpl, 'GitLab', baseUrl, `${project(projectId)}/merge_requests/${iid}`, { 'PRIVATE-TOKEN': config.token }, changes);
    },

    /** Per-file diffs of a merge request (all pages, up to `maxFiles`). */
    async mergeRequestDiffs(projectId: number, iid: number, maxFiles = 500): Promise<GitLabMergeRequestDiff[]> {
      const diffs: GitLabMergeRequestDiff[] = [];
      for (let page = 1; diffs.length < maxFiles; page++) {
        const batch = await get<GitLabMergeRequestDiff[]>(`${project(projectId)}/merge_requests/${iid}/diffs?page=${page}&per_page=100`);
        diffs.push(...batch);
        if (batch.length < 100) break;
      }
      return diffs.slice(0, maxFiles);
    },

    /** All file paths in the repository at a commit (up to `maxFiles`). */
    async listAllFiles(projectId: number, ref: string, maxFiles = 3000): Promise<string[]> {
      const files: string[] = [];
      for (let page = 1; files.length < maxFiles && page <= 30; page++) {
        const batch = await get<GitLabTreeEntry[]>(
          `${project(projectId)}/repository/tree?ref=${encodeURIComponent(ref)}&recursive=true&per_page=100&page=${page}`,
        );
        files.push(...batch.filter(entry => entry.type === 'blob').map(entry => entry.path));
        if (batch.length < 100) break;
      }
      return files.slice(0, maxFiles);
    },

    /** Uploads a file to the project (for images in MR descriptions). Returns its URL relative to the project, as GitLab Markdown uses it. */
    async uploadFile(projectId: number, filename: string, content: Uint8Array): Promise<{ url: string; markdown: string }> {
      const form = new FormData();
      form.append('file', new Blob([content as Uint8Array<ArrayBuffer>]), filename);
      const path = `${project(projectId)}/uploads`;
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'PRIVATE-TOKEN': config.token },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new HttpError('GitLab', response.status, path, (await response.text().catch(() => '')).slice(0, 200));
      return (await response.json()) as { url: string; markdown: string };
    },

    /** Adds a comment to a merge request. Returns the comment's ID. */
    async commentOnMergeRequest(projectId: number, iid: number, body: string): Promise<number> {
      const note = await post<{ id: number }>(`${project(projectId)}/merge_requests/${iid}/notes`, { body });
      return note.id;
    },

    /** Comments on a merge request, oldest first (up to `max`, the newest kept). Includes GitLab's system notes. */
    async mergeRequestNotes(projectId: number, iid: number, max = 200): Promise<GitLabNote[]> {
      const notes: GitLabNote[] = [];
      for (let page = 1; page <= 10; page++) {
        const batch = await get<GitLabNote[]>(`${project(projectId)}/merge_requests/${iid}/notes?sort=asc&order_by=created_at&per_page=100&page=${page}`);
        notes.push(...batch);
        if (batch.length < 100) break;
      }
      return notes.slice(-max);
    },

    /** The GitLab account the factory's token belongs to. */
    currentUser(): Promise<{ username: string; name: string }> {
      return get<{ username: string; name: string }>('/user');
    },

    /** The most recent open merge request from a factory branch, if any. */
    async openFactoryMergeRequest(projectId: number): Promise<GitLabMergeRequest | null> {
      const open = await get<GitLabMergeRequest[]>(`${project(projectId)}/merge_requests?state=opened&order_by=created_at&sort=desc&per_page=50`);
      return open.find(mr => mr.source_branch.startsWith(FACTORY_BRANCH_PREFIX) && mr.target_branch === 'main') ?? null;
    },

    /** Pipelines that ran (or are running) on a commit, newest first. */
    pipelinesForCommit(projectId: number, sha: string): Promise<GitLabPipeline[]> {
      return get<GitLabPipeline[]>(`${project(projectId)}/pipelines?sha=${encodeURIComponent(sha)}&order_by=id&sort=desc&per_page=10`);
    },

    getPipeline(projectId: number, pipelineId: number): Promise<GitLabPipeline> {
      return get<GitLabPipeline>(`${project(projectId)}/pipelines/${pipelineId}`);
    },

    /** Starts a pipeline on a branch (source "api"). Only for merge request branches: never the default branch. */
    createBranchPipeline(projectId: number, ref: string): Promise<GitLabPipeline> {
      return post<GitLabPipeline>(`${project(projectId)}/pipeline`, { ref });
    },

    /** Starts a merge request pipeline (for projects whose CI runs on merge request events). */
    createMergeRequestPipeline(projectId: number, iid: number): Promise<GitLabPipeline> {
      return post<GitLabPipeline>(`${project(projectId)}/merge_requests/${iid}/pipelines`, {});
    },

    pipelineJobs(projectId: number, pipelineId: number): Promise<GitLabJob[]> {
      return get<GitLabJob[]>(`${project(projectId)}/pipelines/${pipelineId}/jobs?per_page=100&include_retried=false`);
    },

    /**
     * Why GitLab failed a pipeline, in its own words (for example "The pipeline
     * failed due to the user not being verified."), or null. Useful when a
     * pipeline failed before any job ran, so there's no job log to read. Only
     * GitLab's GraphQL API has this.
     */
    async pipelineFailureReason(projectId: number, pipelineId: number): Promise<string | null> {
      const found = await getProjectOrNull(projectId);
      if (!found) return null;
      const result = await postJson<{ data?: { project?: { pipeline?: { failureReason?: string | null } | null } | null } }>(
        fetchImpl,
        'GitLab',
        `${config.url.replace(/\/+$/, '')}/api`,
        '/graphql',
        { Authorization: `Bearer ${config.token}` },
        {
          query: 'query($path: ID!, $id: CiPipelineID!) { project(fullPath: $path) { pipeline(id: $id) { failureReason } } }',
          variables: { path: found.path_with_namespace, id: `gid://gitlab/Ci::Pipeline/${pipelineId}` },
        },
      );
      return result.data?.project?.pipeline?.failureReason?.trim() || null;
    },

    /** Members who can merge into protected main (Maintainer or Owner, including inherited from the group), excluding bots. */
    async maintainers(projectId: number): Promise<{ name: string; username: string }[]> {
      const members = await get<{ name: string; username: string; state?: string; access_level: number; bot?: boolean }[]>(
        `${project(projectId)}/members/all?per_page=100`,
      );
      const isBot = (member: { username: string; bot?: boolean }) =>
        member.bot === true || /^(service_account|(group|project)_\d+_bot)/.test(member.username);
      const seen = new Set<string>();
      return members
        .filter(member => member.access_level >= AccessLevel.Maintainer && member.state !== 'blocked' && !isBot(member))
        .filter(member => !seen.has(member.username) && seen.add(member.username))
        .map(member => ({ name: member.name, username: member.username }));
    },

    /** A job's log (plain text). */
    jobLog(projectId: number, jobId: number): Promise<string> {
      return getText(fetchImpl, 'GitLab', baseUrl, `${project(projectId)}/jobs/${jobId}/trace`, { 'PRIVATE-TOKEN': config.token });
    },

    async latestPipeline(projectId: number, ref = 'main'): Promise<GitLabPipeline | null> {
      const pipelines = await get<GitLabPipeline[]>(`${project(projectId)}/pipelines?ref=${encodeURIComponent(ref)}&per_page=1`);
      return pipelines[0] ?? null;
    },

    /** Recent deployments to the `production` environment, newest first. */
    productionDeployments(projectId: number, limit = 5): Promise<GitLabDeployment[]> {
      return get<GitLabDeployment[]>(
        `${project(projectId)}/deployments?environment=production&order_by=created_at&sort=desc&per_page=${limit}`,
      );
    },

    /**
     * Checks a project the factory is about to use (see "GitLab setup per site" in
     * docs/software-factory-plan.md). With `forNewSite`, also requires the repository
     * to be empty apart from the initial README.
     */
    async checkProjectReadiness(projectPath: string, options: { forNewSite?: boolean } = {}): Promise<ProjectReadiness> {
      const problems: string[] = [];
      const found = await getProjectOrNull(projectPath);
      if (!found) {
        return {
          ready: false,
          project: null,
          problems: [
            `Project "${projectPath}" was not found, or the factory's token can't see it. Create it in GitLab and give the factory's token access.`,
          ],
        };
      }

      const accessLevel = Math.max(
        found.permissions?.project_access?.access_level ?? 0,
        found.permissions?.group_access?.access_level ?? 0,
      );
      if (accessLevel < AccessLevel.Developer) {
        problems.push("The factory's token needs the Developer role on this project to push branches and open merge requests.");
      } else if (accessLevel >= AccessLevel.Maintainer) {
        problems.push(
          "The factory's token has Maintainer access or higher, so it could merge into main. Give it the Developer role instead.",
        );
      }

      if (found.empty_repo || !found.default_branch) {
        problems.push('The repository is empty. Initialize it with a README so the main branch exists.');
        return { ready: false, project: found, problems };
      }
      if (found.default_branch !== 'main') {
        problems.push(`The default branch is "${found.default_branch}"; it must be "main".`);
      }

      const protection = await getProtectedBranchOrNull(found.id, 'main');
      if (!protection) {
        problems.push('The main branch is not protected. Protect it with merging limited to Maintainers.');
      } else {
        const tooLow = (levels: { access_level: number }[]) =>
          levels.some(level => level.access_level > AccessLevel.NoAccess && level.access_level < AccessLevel.Maintainer);
        if (tooLow(protection.push_access_levels)) {
          problems.push('Developers can push to main. Set "Allowed to push" to No one or Maintainers.');
        }
        if (tooLow(protection.merge_access_levels)) {
          problems.push('Developers can merge into main. Set "Allowed to merge" to Maintainers.');
        }
      }

      if (options.forNewSite) {
        const tree = await listTree(found.id, found.default_branch);
        const unexpected = tree.filter(entry => !/^readme(\.[a-z]+)?$/i.test(entry.path));
        if (unexpected.length > 0) {
          problems.push(
            `The repository already has content (${unexpected
              .slice(0, 5)
              .map(entry => entry.path)
              .join(', ')}). A new site needs a project with only the initial README.`,
          );
        }
      }

      return { ready: problems.length === 0, project: found, problems };
    },
  };
}

export type GitLabClient = ReturnType<typeof createGitLabClient>;

/**
 * A merge request as people refer to it in chat: "12", "!12", or its URL
 * (https://gitlab.com/group/project/-/merge_requests/12). Returns the IID, and
 * the project path when it's a URL. Null when it isn't a merge request reference.
 */
export function parseMergeRequestRef(input: string): { iid: number; projectPath: string | null } | null {
  const text = input.trim();
  const plain = text.match(/^!?(\d{1,9})$/);
  if (plain) return { iid: Number(plain[1]), projectPath: null };
  try {
    const url = new URL(text);
    const match = url.pathname.match(/^\/(.+?)\/-\/merge_requests\/(\d{1,9})(?:\/|$)/);
    if (match) return { iid: Number(match[2]), projectPath: decodeURIComponent(match[1]) };
  } catch {
    // Not a URL.
  }
  return null;
}
