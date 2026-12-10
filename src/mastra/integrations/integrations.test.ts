import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import { KeyStore } from '../auth/key-store';
import { deriveKey } from '../auth/secrets';
import { configureUserKeys } from '../factory/user-keys';
import { ConfigError, loadConfig, requireGitLab } from '../config';
import { createFigmaClient, figmaClientFor, parseFigmaUrl } from './figma';
import { AccessLevel, type GitLabProject, type GitLabProtectedBranch, createGitLabClient } from './gitlab';
import { type FetchLike, HttpError } from './http';

/** Fake fetch: routes by URL, records requests. Unknown routes return 404. */
function fakeFetch(routes: Record<string, unknown>) {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    requests.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const path = new URL(url).pathname + new URL(url).search;
    const match = Object.entries(routes).find(([route]) => path === route || new URL(url).pathname === route);
    if (!match) return new Response('{"message":"404 Not Found"}', { status: 404 });
    return Response.json(match[1]);
  };
  return { fetchImpl, requests };
}

describe('loadConfig', () => {
  it('treats blank values as unset', () => {
    const config = loadConfig({ GITLAB_TOKEN: '  ', GITLAB_GROUP_ID: '' });
    expect(config).toEqual({ gitlab: null });
    expect(() => requireGitLab(config)).toThrow(ConfigError);
  });

  it('defaults GitLab to gitlab.com', () => {
    const config = loadConfig({ GITLAB_TOKEN: 'glpat-x', GITLAB_GROUP_ID: '123' });
    expect(requireGitLab(config)).toEqual({ url: 'https://gitlab.com', token: 'glpat-x', groupId: '123' });
  });

  it('needs both GitLab token and group', () => {
    expect(loadConfig({ GITLAB_TOKEN: 'glpat-x' }).gitlab).toBeNull();
  });

  it('rejects an invalid GitLab URL', () => {
    expect(() => loadConfig({ GITLAB_URL: 'not a url' })).toThrow(ConfigError);
  });
});

describe('GitLab client: checkProjectReadiness', () => {
  const config = { url: 'https://gitlab.com', token: 'glpat-secret', groupId: '42' };
  const PROJECT = '/api/v4/projects/factory-sites%2Facme';
  const PROTECTION = '/api/v4/projects/7/protected_branches/main';
  const TREE = '/api/v4/projects/7/repository/tree';

  const project = (overrides: Partial<GitLabProject> = {}): GitLabProject => ({
    id: 7,
    name: 'acme',
    path_with_namespace: 'factory-sites/acme',
    web_url: 'https://gitlab.com/factory-sites/acme',
    http_url_to_repo: 'https://gitlab.com/factory-sites/acme.git',
    default_branch: 'main',
    empty_repo: false,
    namespace: { id: 42, full_path: 'factory-sites' },
    permissions: { project_access: null, group_access: { access_level: AccessLevel.Developer } },
    ...overrides,
  });
  const protectedMain = (push: number = AccessLevel.Maintainer, merge: number = AccessLevel.Maintainer): GitLabProtectedBranch => ({
    name: 'main',
    push_access_levels: [{ access_level: push }],
    merge_access_levels: [{ access_level: merge }],
  });
  const readme = [{ name: 'README.md', path: 'README.md', type: 'blob' }];

  it('accepts a correctly set up project', async () => {
    const { fetchImpl, requests } = fakeFetch({ [PROJECT]: project(), [PROTECTION]: protectedMain(AccessLevel.NoAccess), [TREE]: readme });
    const result = await createGitLabClient(config, fetchImpl).checkProjectReadiness('factory-sites/acme', { forNewSite: true });
    expect(result.problems).toEqual([]);
    expect(result.ready).toBe(true);
    expect(requests[0].headers['PRIVATE-TOKEN']).toBe('glpat-secret');
  });

  it('reports a missing project', async () => {
    const { fetchImpl } = fakeFetch({});
    const result = await createGitLabClient(config, fetchImpl).checkProjectReadiness('factory-sites/acme');
    expect(result.ready).toBe(false);
    expect(result.problems[0]).toMatch(/not found/);
  });

  it('reports an empty repository', async () => {
    const { fetchImpl } = fakeFetch({ [PROJECT]: project({ empty_repo: true, default_branch: null }) });
    const result = await createGitLabClient(config, fetchImpl).checkProjectReadiness('factory-sites/acme');
    expect(result.problems).toEqual([expect.stringMatching(/Initialize it with a README/)]);
  });

  it('refuses a token that could merge', async () => {
    const { fetchImpl } = fakeFetch({
      [PROJECT]: project({ permissions: { project_access: { access_level: AccessLevel.Maintainer }, group_access: null } }),
      [PROTECTION]: protectedMain(),
    });
    const result = await createGitLabClient(config, fetchImpl).checkProjectReadiness('factory-sites/acme');
    expect(result.ready).toBe(false);
    expect(result.problems.join()).toMatch(/could merge into main/);
  });

  it('refuses a token without push access', async () => {
    const { fetchImpl } = fakeFetch({
      [PROJECT]: project({ permissions: { project_access: { access_level: 20 }, group_access: null } }),
      [PROTECTION]: protectedMain(),
    });
    const result = await createGitLabClient(config, fetchImpl).checkProjectReadiness('factory-sites/acme');
    expect(result.problems.join()).toMatch(/needs the Developer role/);
  });

  it('requires main to be protected against developers', async () => {
    const unprotected = await createGitLabClient(config, fakeFetch({ [PROJECT]: project() }).fetchImpl).checkProjectReadiness(
      'factory-sites/acme',
    );
    expect(unprotected.problems.join()).toMatch(/not protected/);

    const weak = await createGitLabClient(
      config,
      fakeFetch({ [PROJECT]: project(), [PROTECTION]: protectedMain(AccessLevel.Developer, AccessLevel.Developer) }).fetchImpl,
    ).checkProjectReadiness('factory-sites/acme');
    expect(weak.problems).toHaveLength(2);
    expect(weak.problems.join()).toMatch(/can push to main.*can merge into main/s);
  });

  it('requires a new site project to contain only the README', async () => {
    const { fetchImpl } = fakeFetch({
      [PROJECT]: project(),
      [PROTECTION]: protectedMain(),
      [TREE]: [...readme, { name: 'src', path: 'src', type: 'tree' }],
    });
    const result = await createGitLabClient(config, fetchImpl).checkProjectReadiness('factory-sites/acme', { forNewSite: true });
    expect(result.problems.join()).toMatch(/already has content \(src\)/);
  });

  it('does not leak the token in errors', async () => {
    const fetchImpl: FetchLike = async () => new Response('server exploded', { status: 500 });
    const error = await createGitLabClient(config, fetchImpl)
      .checkProjectReadiness('factory-sites/acme')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(String((error as Error).message)).not.toContain('glpat-secret');
    expect((error as HttpError).status).toBe(500);
  });
});

describe('parseFigmaUrl', () => {
  it.each([
    ['https://www.figma.com/design/AbC123/Acme-Site?node-id=12-34&t=x', { fileKey: 'AbC123', nodeId: '12:34' }],
    ['https://www.figma.com/file/AbC123/Acme', { fileKey: 'AbC123', nodeId: null }],
    ['https://figma.com/proto/AbC123/Acme?node-id=1-2', { fileKey: 'AbC123', nodeId: '1:2' }],
    ['https://www.figma.com/design/AbC123/branch/BrX9/Acme', { fileKey: 'BrX9', nodeId: null }],
  ])('%s', (url, expected) => {
    expect(parseFigmaUrl(url)).toEqual(expected);
  });

  it.each(['not a url', 'https://example.com/design/AbC123/x', 'http://www.figma.com/design/AbC123/x', 'https://www.figma.com/files/recent'])(
    'rejects %s',
    url => expect(parseFigmaUrl(url)).toBeNull(),
  );
});

describe('Figma client', () => {
  const config = { token: 'figd_secret' };

  it('gets a file with depth and sends the token header', async () => {
    const { fetchImpl, requests } = fakeFetch({
      '/v1/files/AbC123': { name: 'Acme', lastModified: '2026-11-30T10:00:00Z', version: '99', document: {}, components: {}, styles: {} },
    });
    const file = await createFigmaClient(config, fetchImpl).getFile('AbC123', { depth: 2 });
    expect(file.version).toBe('99');
    expect(requests[0].url).toBe('https://api.figma.com/v1/files/AbC123?depth=2');
    expect(requests[0].headers['X-Figma-Token']).toBe('figd_secret');
  });

  it('lists versions', async () => {
    const { fetchImpl } = fakeFetch({
      '/v1/files/AbC123/versions': { versions: [{ id: '99', created_at: '2026-11-30T10:00:00Z', label: null, description: null, user: { handle: 'd' } }] },
    });
    expect((await createFigmaClient(config, fetchImpl).getVersions('AbC123'))[0].id).toBe('99');
  });

  it("uses the signed-in person's own Figma token", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'figma-keys-'));
    const store = new KeyStore(join(dir, 'user-keys.json'), deriveKey('k'.repeat(64), 'key-store'));
    store.set('gitlab:7', 'figma', 'figd_alice');
    configureUserKeys({ store, settingsUrl: 'http://factory.local/factory/settings' });
    try {
      const context = new RequestContext();
      context.set(MASTRA_NORMALIZED_USER_KEY, { id: 'gitlab:7' });
      const { fetchImpl, requests } = fakeFetch({ '/v1/files/AbC123/versions': { versions: [] } });
      await figmaClientFor(context, fetchImpl).getVersions('AbC123');
      expect(requests[0].headers['X-Figma-Token']).toBe('figd_alice');
      expect(() => figmaClientFor(new RequestContext(), fetchImpl)).toThrow(/no signed-in user/);
    } finally {
      configureUserKeys(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders images and surfaces Figma errors', async () => {
    const ok = fakeFetch({ '/v1/images/AbC123': { err: null, images: { '1:2': 'https://figma-alpha-api.s3/img.png' } } });
    const images = await createFigmaClient(config, ok.fetchImpl).renderImages('AbC123', ['1:2', '3:4'], { scale: 2 });
    expect(images['1:2']).toContain('img.png');
    expect(ok.requests[0].url).toContain('ids=1%3A2%2C3%3A4');

    const failed = fakeFetch({ '/v1/images/AbC123': { err: 'Invalid node', images: {} } });
    await expect(createFigmaClient(config, failed.fetchImpl).renderImages('AbC123', ['1:2'])).rejects.toThrow(/Invalid node/);
  });
});
