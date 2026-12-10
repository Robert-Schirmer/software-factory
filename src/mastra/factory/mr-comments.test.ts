import { describe, expect, it } from 'vitest';
import type { GitLabMergeRequest, GitLabNote, GitLabProject } from '../integrations/gitlab';
import { type CommentsGitLab, mergeRequestComments } from './mr-comments';

const project = { id: 7, path_with_namespace: 'group/site' } as GitLabProject;
const mr = { iid: 5, title: 'Fix nav', web_url: 'https://gitlab.com/group/site/-/merge_requests/5', state: 'merged', author: { username: 'bella', name: 'Bella' } } as GitLabMergeRequest;

const note = (id: number, overrides: Partial<GitLabNote> = {}): GitLabNote => ({
  id,
  body: `comment ${id}`,
  author: { username: 'bella', name: 'Bella' },
  created_at: `2026-12-10T01:0${id}:00Z`,
  system: false,
  ...overrides,
});

function fakeGitLab(notes: GitLabNote[], options: { factory?: string | null } = {}) {
  const calls: string[] = [];
  const gitlab: CommentsGitLab = {
    getProject: async path => (calls.push(`project ${path}`), path === 'group/site' ? project : null),
    getMergeRequest: async (_id, iid) => {
      if (iid !== 5) throw new Error('404');
      return mr;
    },
    mergeRequestNotes: async () => notes,
    currentUser: async () => {
      if (options.factory === null) throw new Error('401');
      return { username: options.factory ?? 'factory_bot', name: 'Factory' };
    },
  };
  return { gitlab, calls };
}

describe('merge request comments', () => {
  it("marks the factory's own reviews, and leaves out GitLab's activity notes", async () => {
    const { gitlab } = fakeGitLab([
      note(1, { body: 'added 1 commit', system: true }),
      note(2, { body: '### 🔎 Merge request review\n\n**Risk: medium**', author: { username: 'factory_bot', name: 'Factory' } }),
      note(3, { body: 'Please check mobile', type: 'DiffNote', resolvable: true, resolved: false, position: { new_path: 'src/Nav.astro', new_line: 12 } }),
    ]);
    const result = await mergeRequestComments(gitlab, 'https://gitlab.com/group/site/-/merge_requests/5');
    expect(result.mergeRequest).toEqual({ title: 'Fix nav', url: mr.web_url, state: 'merged', author: 'Bella' });
    expect(result.comments).toEqual([
      { author: 'Factory (@factory_bot)', createdAt: '2026-12-10T01:02:00Z', fromFactory: true, onFile: null, resolved: null, body: '### 🔎 Merge request review\n\n**Risk: medium**' },
      { author: 'Bella (@bella)', createdAt: '2026-12-10T01:03:00Z', fromFactory: false, onFile: 'src/Nav.astro:12', resolved: false, body: 'Please check mobile' },
    ]);
    expect(result.omitted).toBe(0);
    expect(result.note).toMatch(/third-party text/);
  });

  it('accepts a number with the project path, and explains what is missing', async () => {
    const { gitlab } = fakeGitLab([]);
    expect((await mergeRequestComments(gitlab, '!5', 'group/site')).note).toMatch(/no comments yet/);
    await expect(mergeRequestComments(gitlab, '5')).rejects.toThrow(/project path/);
    await expect(mergeRequestComments(gitlab, 'please')).rejects.toThrow(/isn't a merge request/);
    await expect(mergeRequestComments(gitlab, '!5', 'group/other')).rejects.toThrow(/can't see group\/other/);
    await expect(mergeRequestComments(gitlab, '!9', 'group/site')).rejects.toThrow(/!9 wasn't found/);
  });

  it('never marks comments as the factory\'s when its account is unknown, and keeps long threads short', async () => {
    const many = Array.from({ length: 45 }, (_, i) => note(i + 1, { author: { username: 'factory_bot', name: 'Factory' }, body: 'x'.repeat(i === 44 ? 9000 : 10) }));
    const unknown = await mergeRequestComments(fakeGitLab(many, { factory: null }).gitlab, '!5', 'group/site');
    expect(unknown.comments.every(comment => !comment.fromFactory)).toBe(true);
    expect(unknown.comments).toHaveLength(40);
    expect(unknown.omitted).toBe(5);
    expect(unknown.comments.at(-1)!.body).toMatch(/7000 more characters not shown/);

    const known = await mergeRequestComments(fakeGitLab(many).gitlab, '!5', 'group/site');
    expect(known.comments.at(-1)!.body).toMatch(/1000 more characters not shown/);
  });
});
