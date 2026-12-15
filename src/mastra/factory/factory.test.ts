import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlueprintOutputSchema, type BlueprintOutput, formatChangePlan, routeToFile, toBlueprint, toChangePlan } from './blueprint';
import { changedPaths, checkoutRemoteBranch, commitAll, commitsBetween, createBranch, git, push, restorePaths, syncMain } from './git';
import {
  FACTORY_SUBJECT_PREFIX,
  type WorkCopy,
  developerMergeRequest,
  isFactoryCommit,
  outsideChanges,
  pushToDeveloperMergeRequest,
  revertUnapprovedProtectedChanges,
  updateMergeRequest,
} from './pipeline';
import type { GitLabMergeRequest } from '../integrations/gitlab';
import { createGitLabClient } from '../integrations/gitlab';
import { extractSummary } from '../workflows/iterate-site';
import { dependenciesUpToDate } from './checks';
import { fileToRoute, reconcileSitePlan } from './reconcile';
import { readSiteState } from './site-files';
import { copyTemplate } from './template';
import { siteWorkDir, templateDir } from './workdir';

const TEMPLATE = new URL('../../../templates/astro-site/', import.meta.url).pathname;
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-test-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A bare "remote" with one README commit on main, like a freshly created GitLab project. */
async function createRemote(name: string): Promise<string> {
  const remote = join(root, `${name}.git`);
  mkdirSync(remote);
  await git(remote, ['init', '--quiet', '--bare', '--initial-branch=main']);
  const seed = join(root, `${name}-seed`);
  mkdirSync(seed);
  await git(seed, ['init', '--quiet', '--initial-branch=main']);
  writeFileSync(join(seed, 'README.md'), '# Site\n');
  await git(seed, ['add', '.']);
  await git(seed, ['-c', 'user.name=Human', '-c', 'user.email=h@example.com', 'commit', '--quiet', '-m', 'Initial commit']);
  await git(seed, ['push', '--quiet', remote, 'main']);
  return remote;
}

describe('git helpers', () => {
  it('syncs, branches, commits and pushes without storing credentials', async () => {
    const remote = await createRemote('basic');
    const work = join(root, 'basic-work');
    const base = await syncMain(work, remote, { token: 'glpat-must-not-be-stored' });
    expect(base).toMatch(/^[0-9a-f]{40}$/);

    await createBranch(work, 'factory/test');
    writeFileSync(join(work, 'page.txt'), 'hello');
    expect(await changedPaths(work)).toEqual(['page.txt']);
    const sha = await commitAll(work, `${FACTORY_SUBJECT_PREFIX}Add page`);
    await push(work, 'factory/test', null);

    expect(await git(remote, ['rev-parse', 'factory/test'])).toBe(sha);
    expect(readFileSync(join(work, '.git/config'), 'utf8')).not.toContain('glpat');
  });

  it('resets leftovers from an earlier run when syncing again', async () => {
    const remote = await createRemote('reset');
    const work = join(root, 'reset-work');
    await syncMain(work, remote, null);
    writeFileSync(join(work, 'leftover.txt'), 'x');
    writeFileSync(join(work, 'README.md'), 'changed');
    await syncMain(work, remote, null);
    expect(existsSync(join(work, 'leftover.txt'))).toBe(false);
    expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('# Site\n');
    expect(await git(work, ['branch', '--show-current'])).toBe('main');
  });

  it('reports modified tracked files with their full path', async () => {
    const remote = await createRemote('status');
    const work = join(root, 'status-work');
    await syncMain(work, remote, null);
    writeFileSync(join(work, 'README.md'), 'edited');
    writeFileSync(join(work, '.hidden'), 'new');
    expect((await changedPaths(work)).sort()).toEqual(['.hidden', 'README.md']);
  });

  it('restores tracked files and removes new ones', async () => {
    const remote = await createRemote('restore');
    const work = join(root, 'restore-work');
    await syncMain(work, remote, null);
    writeFileSync(join(work, 'README.md'), 'edited');
    writeFileSync(join(work, 'new.txt'), 'new');
    await restorePaths(work, ['README.md', 'new.txt']);
    expect(await changedPaths(work)).toEqual([]);
  });
});

describe('outside changes', () => {
  it('lists developer commits since the last reconciled commit, skipping factory commits', async () => {
    const remote = await createRemote('outside');
    const work = join(root, 'outside-work');
    const reconciled = await syncMain(work, remote, null);

    writeFileSync(join(work, 'a.txt'), 'factory');
    await commitAll(work, `${FACTORY_SUBJECT_PREFIX}Build pages`);
    writeFileSync(join(work, 'b.txt'), 'developer');
    await git(work, ['add', '.']);
    await git(work, ['commit', '--quiet', '--author=Dana Developer <d@example.com>', '-m', 'Fix footer link']);
    const head = await git(work, ['rev-parse', 'HEAD']);

    const outside = await outsideChanges(work, reconciled, head);
    expect(outside.map(commit => commit.subject)).toEqual(['Fix footer link']);
    expect(outside[0].author).toBe('Dana Developer');
    expect(await commitsBetween(work, reconciled, head)).toHaveLength(2);
    expect(await outsideChanges(work, null, head)).toEqual([]);
  });

  it.each([
    [{ author: 'Software Factory', subject: 'Anything' }, true],
    [{ author: 'factory-bot', subject: 'Factory: Add FAQ page' }, true],
    [{ author: 'Maintainer', subject: "Merge branch 'factory/update-20261130-120000' into 'main'" }, true],
    [{ author: 'Maintainer', subject: "Merge branch 'feature/team-page' into 'main'" }, false],
    [{ author: 'Dana', subject: 'Update hero copy' }, false],
  ])('isFactoryCommit(%j) is %s', (commit, expected) => {
    expect(isFactoryCommit(commit)).toBe(expected);
  });
});

describe('template copy', () => {
  it('copies source files and skips build artifacts', () => {
    const dest = join(root, 'template-copy');
    const copied = copyTemplate(TEMPLATE, dest);
    expect(copied).toEqual(expect.arrayContaining(['AGENTS.md', '.gitlab-ci.yml', '.factory/site.json', 'infra/app.ts', 'scripts/deploy.sh', 'package-lock.json']));
    expect(copied.some(path => /^(node_modules|dist|cdk\.out|\.astro)\//.test(path))).toBe(false);
    expect(copied).not.toContain('src/styles/tokens.css');
    expect(readSiteState(dest).slug).toBe('example-site');
  });

  it('finds the template from a nested working directory', () => {
    expect(templateDir({ FACTORY_TEMPLATE_DIR: TEMPLATE })).toBe(TEMPLATE.replace(/\/$/, ''));
  });
});

describe('protected files', () => {
  it('reverts protected changes that were not approved', async () => {
    const remote = await createRemote('protected');
    const work = join(root, 'protected-work');
    await syncMain(work, remote, null);
    copyTemplate(TEMPLATE, work);
    await commitAll(work, 'template');

    writeFileSync(join(work, '.gitlab-ci.yml'), 'changed');
    writeFileSync(join(work, 'infra/app.ts'), 'changed');
    writeFileSync(join(work, 'src/pages/faq.astro'), '---\n---\n<p>FAQ</p>\n');
    const reverted = await revertUnapprovedProtectedChanges(work, ['infra/app.ts']);

    expect(reverted).toEqual(['.gitlab-ci.yml']);
    expect((await changedPaths(work)).sort()).toEqual(['infra/app.ts', 'src/pages/faq.astro']);
  });
});

describe('reconcileSitePlan', () => {
  it('rebuilds pages from files and keeps known details', () => {
    const dir = join(root, 'reconcile');
    copyTemplate(TEMPLATE, dir);
    writeFileSync(join(dir, 'src/pages/about.astro'), '<BaseLayout title="About us">\n</BaseLayout>\n');
    mkdirSync(join(dir, 'src/pages/services'));
    writeFileSync(join(dir, 'src/pages/services/design.astro'), '<p>x</p>\n');

    const plan = reconcileSitePlan(dir, {
      pages: [{ route: '/', file: 'src/pages/index.astro', title: 'Home', sections: ['hero'] }],
      components: [],
    });
    expect(plan.pages).toEqual([
      { route: '/', file: 'src/pages/index.astro', title: 'Home', sections: ['hero'] },
      { route: '/about/', file: 'src/pages/about.astro', title: 'About us', sections: [] },
      { route: '/services/design/', file: 'src/pages/services/design.astro', title: 'Design', sections: [] },
    ]);
    expect(plan.components.map(component => component.name)).toEqual(['Button', 'Footer', 'Header', 'Section']);
  });

  it.each([
    ['index.astro', '/'],
    ['about.astro', '/about/'],
    ['services/index.astro', '/services/'],
    ['services/design.astro', '/services/design/'],
  ])('fileToRoute(%s) is %s', (file, route) => {
    expect(fileToRoute(file)).toBe(route);
    if (!file.includes('index')) expect(routeToFile(route)).toBe(`src/pages/${file}`);
  });
});

describe('planner output conversion', () => {
  const output: BlueprintOutput = {
    dependencies: [],
    brief: '# Brief',
    site: {
      name: 'Acme Dental',
      description: 'Family dentistry in Springfield.',
      nav: [
        { label: 'Home', href: '/' },
        { label: 'Services', href: '/services' },
      ],
      footer: '© Acme Dental',
    },
    colors: ['primary', 'primary-foreground', 'background', 'foreground', 'muted', 'muted-foreground', 'border'].map(name => ({
      name,
      value: '#123456',
    })),
    fonts: { heading: 'Georgia, serif', body: 'system-ui, sans-serif' },
    radius: { sm: '0.25rem', md: '0.5rem', lg: '1rem' },
    pages: [
      { route: '/', title: 'Home', sections: ['hero'], content: 'Welcome' },
      { route: 'services', title: 'Services', sections: ['list'], content: 'Cleanings' },
    ],
  };

  it('normalizes routes and builds valid files', () => {
    expect(BlueprintOutputSchema.safeParse(output).success).toBe(true);
    const blueprint = toBlueprint(output);
    expect(blueprint.plan.pages.map(page => [page.route, page.file])).toEqual([
      ['/', 'src/pages/index.astro'],
      ['/services/', 'src/pages/services.astro'],
    ]);
    expect(blueprint.siteData.nav[1].href).toBe('/services/');
    expect(blueprint.tokens.color.primary).toBe('#123456');
  });

  it('accepts links to sections of planned pages', () => {
    const withAnchors = { ...output, site: { ...output.site, nav: [...output.site.nav, { label: 'Care', href: '/#care' }, { label: 'List', href: '/services#list' }] } };
    expect(toBlueprint(withAnchors).siteData.nav.map(item => item.href)).toEqual(['/', '/services/', '/#care', '/services/#list']);
  });

  it('lists every problem for the retry prompt', () => {
    const bad = {
      ...output,
      colors: output.colors.filter(color => color.name !== 'border'),
      site: { ...output.site, nav: [...output.site.nav, { label: 'Blog', href: '/blog' }] },
    };
    expect(() => toBlueprint(bad)).toThrow(/color\.border is required[\s\S]*"\/blog\/" is not one of the planned pages/);
  });

  it('requires protected files to be declared in change plans', () => {
    const plan = {
      summary: 'Add CDN',
      highlights: ['Faster page loads worldwide'],
      files: [{ path: 'infra/app.ts', action: 'modify' as const, reason: 'CloudFront' }],
      pagesAffected: [],
      touchesProtectedFiles: false,
      dependencies: [],
      visualCheck: false,
      outOfScope: null,
    };
    expect(() => toChangePlan(plan)).toThrow(/touchesProtectedFiles/);
    expect(toChangePlan({ ...plan, touchesProtectedFiles: true }).source).toBe('request');
  });
});

describe('siteWorkDir', () => {
  it('maps project paths to directories under the work dir', () => {
    expect(siteWorkDir('factory-sites/acme', { FACTORY_WORKDIR: '/tmp/sf' })).toBe('/tmp/sf/factory-sites__acme');
  });

  it.each(['acme', '../etc/passwd', 'group/../x', 'group/a b'])('rejects %s', path => {
    expect(() => siteWorkDir(path, { FACTORY_WORKDIR: '/tmp/sf' })).toThrow();
  });
});

describe('formatChangePlan', () => {
  // The plan the planner produced in the first real FAQ chat, with the new highlights.
  const output = {
    summary: 'Add an FAQ page with example questions, linked from the menu',
    highlights: ['A new FAQ page at /faq/ with three example questions and answers', 'An FAQ link in the menu on every page'],
    files: [
      { path: 'src/pages/faq.astro', action: 'create' as const, reason: 'New FAQ page' },
      { path: 'src/data/site.json', action: 'modify' as const, reason: 'Add FAQ to the menu' },
      { path: '.factory/site-plan.json', action: 'modify' as const, reason: 'Skipped: the factory maintains .factory/ files' },
    ],
    pagesAffected: ['/faq/', '/', '/404'],
    touchesProtectedFiles: false,
    dependencies: [],
    visualCheck: false,
    outOfScope: null,
  };

  it('drops .factory/ entries and reads as plain text', () => {
    const plan = toChangePlan(output);
    expect(plan.files.map(file => file.path)).toEqual(['src/pages/faq.astro', 'src/data/site.json']);
    expect(formatChangePlan(plan)).toBe(
      [
        '**Add an FAQ page with example questions, linked from the menu**',
        '',
        '**What changes**',
        '- A new FAQ page at /faq/ with three example questions and answers',
        '- An FAQ link in the menu on every page',
        '',
        '**Pages:** `/faq/`, `/` (navigation, layout or styles change on every page)',
        '',
        '**Files (2)**',
        '- New `src/pages/faq.astro`: New FAQ page',
        '- Change `src/data/site.json`: Add FAQ to the menu',
        '',
        'Reply **yes** to open a merge request with this change, or tell me what to change.',
      ].join('\n'),
    );
  });

  it('says when the change joins an open merge request', () => {
    const text = formatChangePlan(toChangePlan(output), {
      openMergeRequest: { title: 'Factory: Create Test Website site', url: 'https://gitlab.com/g/p/-/merge_requests/3' },
    });
    expect(text).toMatch(/added to the open merge request \[Factory: Create Test Website site\]\(https:\/\/gitlab\.com\/g\/p\/-\/merge_requests\/3\)\. Reply \*\*yes\*\* to add it/);
  });

  it('warns about infrastructure and lists outside changes', () => {
    const plan = toChangePlan({
      ...output,
      files: [{ path: 'infra/app.ts', action: 'modify' as const, reason: 'Add CloudFront' }],
      touchesProtectedFiles: true,
    });
    const text = formatChangePlan(plan, { outsideChanges: '- abc12345 Fix footer link (Dana)' });
    expect(text).toContain('⚠️ **Touches infrastructure or deployment files.**');
    expect(text).toContain('**Changes merged outside the factory**');
    expect(text).toContain('Fix footer link (Dana)');
  });
});

describe('iterating on an open merge request', () => {
  it('continues from the MR branch, including commits pushed by others', async () => {
    const remote = await createRemote('iterate');
    const first = join(root, 'iterate-first');
    await syncMain(first, remote, null);
    await createBranch(first, 'factory/update-1');
    writeFileSync(join(first, 'faq.txt'), 'v1');
    await commitAll(first, `${FACTORY_SUBJECT_PREFIX}Add FAQ`);
    await push(first, 'factory/update-1', null);

    // A second run (fresh work copy) picks up the branch, adds to it and pushes again.
    const second = join(root, 'iterate-second');
    await syncMain(second, remote, null);
    await checkoutRemoteBranch(second, 'factory/update-1');
    expect(readFileSync(join(second, 'faq.txt'), 'utf8')).toBe('v1');
    writeFileSync(join(second, 'faq.txt'), 'v2');
    const sha = await commitAll(second, `${FACTORY_SUBJECT_PREFIX}Shorter FAQ answers`);
    await push(second, 'factory/update-1', null);
    expect(await git(remote, ['rev-parse', 'factory/update-1'])).toBe(sha);
    expect(await git(remote, ['rev-list', '--count', 'main..factory/update-1'])).toBe('2');
  });

  it('finds the open factory MR and ignores developer MRs', async () => {
    const mrs = [
      { iid: 9, title: 'Team page', source_branch: 'feature/team', target_branch: 'main' },
      { iid: 7, title: 'Factory: Add FAQ', source_branch: 'factory/update-1', target_branch: 'main' },
    ];
    const fetchImpl = async (url: string) =>
      url.includes('/merge_requests?state=opened') ? Response.json(mrs) : new Response('{}', { status: 404 });
    const gitlab = createGitLabClient({ url: 'https://gitlab.com', token: 't', groupId: '1' }, fetchImpl);
    expect((await gitlab.openFactoryMergeRequest(1))?.iid).toBe(7);
  });

  it('appends numbered, short update sections to the MR description', async () => {
    const remote = await createRemote('mr-update');
    const work = join(root, 'mr-update-work');
    await syncMain(work, remote, null);
    await createBranch(work, 'factory/update-1');
    writeFileSync(join(work, 'x.txt'), 'x');
    await commitAll(work, `${FACTORY_SUBJECT_PREFIX}x`);
    await git(work, ['remote', 'set-url', 'origin', remote]);

    let description = 'Add an FAQ page\n\n- A new FAQ page';
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        description = JSON.parse(String(init.body)).description;
        return Response.json({ iid: 7, description });
      }
      return Response.json({ iid: 7, description });
    };
    const gitlab = createGitLabClient({ url: 'https://gitlab.com', token: 't', groupId: '1' }, fetchImpl);
    const copy = { gitlab, token: 't', project: { id: 1 }, siteDir: work, baseSha: '', openMr: null } as unknown as WorkCopy;
    const mr = { iid: 7, url: 'https://gitlab.com/g/p/-/merge_requests/7', title: 'Factory: Add FAQ', branch: 'factory/update-1' };

    // push() uses auth; a null-token local remote ignores the header.
    const first = await updateMergeRequest({ ...copy, token: '' } as WorkCopy, mr, { section: 'Shorter answers\n\n- Answers fit on one line' });
    const second = await updateMergeRequest({ ...copy, token: '' } as WorkCopy, mr, { section: 'Darker blue' });
    expect([first.round, second.round]).toEqual([1, 2]);
    expect(description).toBe(
      'Add an FAQ page\n\n- A new FAQ page\n\n---\n\n## Update 1: Shorter answers\n\n- Answers fit on one line\n\n---\n\n## Update 2: Darker blue',
    );
  });
});

describe("a developer's merge request", () => {
  const project = { id: 1, path_with_namespace: 'group/site', default_branch: 'main' };
  const bellaMr = {
    iid: 5,
    title: 'Fix nav',
    web_url: 'https://gitlab.com/group/site/-/merge_requests/5',
    state: 'opened',
    source_branch: 'updates-responsive',
    target_branch: 'main',
    source_project_id: 1,
    target_project_id: 1,
    sha: 'abc12345',
    author: { username: 'bella', name: 'Bella' },
  } as GitLabMergeRequest;
  const fake = (mr: Partial<GitLabMergeRequest> | null, options: { protectedBranch?: boolean; siteFile?: boolean } = {}) => ({
    getMergeRequest: async () => {
      if (!mr) throw new Error('404');
      return { ...bellaMr, ...mr } as GitLabMergeRequest;
    },
    getProtectedBranch: async () => (options.protectedBranch ? ({ name: 'x', push_access_levels: [], merge_access_levels: [] }) : null),
    getFile: async () => (options.siteFile === false ? null : '{}'),
  });

  it('accepts an open merge request from an unprotected branch of the same site', async () => {
    expect(await developerMergeRequest(fake({}), project, 'https://gitlab.com/group/site/-/merge_requests/5')).toEqual({
      iid: 5,
      url: bellaMr.web_url,
      title: 'Fix nav',
      branch: 'updates-responsive',
      author: 'Bella',
      sha: 'abc12345',
    });
    expect(await developerMergeRequest(fake({ source_branch: 'factory/update-1' }), project, '!5')).toBeNull();
  });

  it('refuses forks, protected or wrong branches, other projects, closed merge requests and non-sites', async () => {
    await expect(developerMergeRequest(fake({}), project, 'https://gitlab.com/group/other/-/merge_requests/5')).rejects.toThrow(/in group\/other/);
    await expect(developerMergeRequest(fake(null), project, '!5')).rejects.toThrow(/wasn't found/);
    await expect(developerMergeRequest(fake({ state: 'merged' }), project, '!5')).rejects.toThrow(/is merged/);
    await expect(developerMergeRequest(fake({ source_project_id: 2 }), project, '!5')).rejects.toThrow(/fork/);
    await expect(developerMergeRequest(fake({ target_branch: 'staging' }), project, '!5')).rejects.toThrow(/goes into staging/);
    await expect(developerMergeRequest(fake({ source_branch: 'main' }), project, '!5')).rejects.toThrow(/source branch is main/);
    await expect(developerMergeRequest(fake({}, { protectedBranch: true }), project, '!5')).rejects.toThrow(/is protected/);
    await expect(developerMergeRequest(fake({}, { siteFile: false }), project, '!5')).rejects.toThrow(/isn't a factory site/);
    await expect(developerMergeRequest(fake({}), project, 'that one')).rejects.toThrow(/isn't a merge request/);
  });

  it('pushes without force, comments instead of editing the description, and stops if the developer pushed meanwhile', async () => {
    const remote = await createRemote('developer-mr');
    const bella = join(root, 'developer-mr-bella');
    await syncMain(bella, remote, null);
    await createBranch(bella, 'updates-responsive');
    writeFileSync(join(bella, 'nav.txt'), 'v1');
    await git(bella, ['-c', 'user.name=Bella', '-c', 'user.email=b@example.com', 'add', '.']);
    await git(bella, ['-c', 'user.name=Bella', '-c', 'user.email=b@example.com', 'commit', '--quiet', '-m', 'Fix nav']);
    await git(bella, ['push', '--quiet', 'origin', 'updates-responsive']);

    const factory = join(root, 'developer-mr-factory');
    await syncMain(factory, remote, null);
    await checkoutRemoteBranch(factory, 'updates-responsive');
    writeFileSync(join(factory, 'nav.txt'), 'v2');
    const sha = await commitAll(factory, `${FACTORY_SUBJECT_PREFIX}Fix mobile nav`);

    const requests: { method: string; url: string }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method ?? 'GET', url });
      return Response.json({ id: 1 });
    };
    const gitlab = createGitLabClient({ url: 'https://gitlab.com', token: 't', groupId: '1' }, fetchImpl);
    const work = { gitlab, token: '', project: { id: 1 }, siteDir: factory, baseSha: '', openMr: null } as unknown as WorkCopy;
    const mr = { iid: 5, url: bellaMr.web_url, title: 'Fix nav', branch: 'updates-responsive', author: 'Bella', sha: 'x' };

    await pushToDeveloperMergeRequest(work, mr, 'Change from the factory');
    expect(await git(remote, ['rev-parse', 'updates-responsive'])).toBe(sha);
    expect(requests).toEqual([{ method: 'POST', url: 'https://gitlab.com/api/v4/projects/1/merge_requests/5/notes' }]);

    // Bella pushes again (without pulling the factory's commit); the factory's next push must not overwrite hers.
    writeFileSync(join(bella, 'faq.txt'), 'new');
    await git(bella, ['add', '.']);
    await git(bella, ['-c', 'user.name=Bella', '-c', 'user.email=b@example.com', 'commit', '--quiet', '-m', 'FAQ']);
    await git(bella, ['push', '--quiet', '--force', 'origin', 'updates-responsive']);
    const hers = await git(remote, ['rev-parse', 'updates-responsive']);

    writeFileSync(join(factory, 'nav.txt'), 'v3');
    await commitAll(factory, `${FACTORY_SUBJECT_PREFIX}Again`);
    await expect(pushToDeveloperMergeRequest(work, mr, 'again')).rejects.toThrow(/Nothing was pushed: someone pushed/);
    expect(await git(remote, ['rev-parse', 'updates-responsive'])).toBe(hers);
    expect(requests).toHaveLength(1);
  });
});

describe('quick iteration helpers', () => {
  it.each([
    ['Updated the hero.\n\nSummary: Shortened the home page headline', 'make it shorter', 'Shortened the home page headline'],
    ['Done.\nsummary: **Darker** blue primary color', 'darker blue', 'Darker blue primary color'],
    ['No summary line here', 'Use a darker blue for buttons\nand links', 'Use a darker blue for buttons'],
    [`Summary: ${'word '.repeat(30)}`, 'x', `${'word '.repeat(13).trim()}…`],
  ])('extractSummary(%j)', (reply, feedback, expected) => {
    expect(extractSummary(reply, feedback)).toBe(expected);
  });

  it('skips reinstalling only while package-lock.json is unchanged', async () => {
    const { createHash } = await import('node:crypto');
    const dir = join(root, 'deps');
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'package-lock.json'), '{"v":1}');
    expect(dependenciesUpToDate(dir)).toBe(false);

    const hash = createHash('sha256').update('{"v":1}').digest('hex');
    writeFileSync(join(dir, 'node_modules/.factory-lockfile-sha256'), hash);
    expect(dependenciesUpToDate(dir)).toBe(true);

    writeFileSync(join(dir, 'package-lock.json'), '{"v":2}');
    expect(dependenciesUpToDate(dir)).toBe(false);
  });
});

describe('model choice', () => {
  it('uses the chosen model only if it is on the list', async () => {
    const { RequestContext } = await import('@mastra/core/request-context');
    const { chosenModelId, DEFAULT_MODEL_ID, MODEL_CONTEXT_KEY } = await import('./models');
    const context = new RequestContext();
    expect(chosenModelId(context)).toBe(DEFAULT_MODEL_ID);
    context.set(MODEL_CONTEXT_KEY, 'anthropic/claude-haiku-5-5');
    expect(chosenModelId(context)).toBe('anthropic/claude-haiku-5-5');
    context.set(MODEL_CONTEXT_KEY, 'openai/gpt-6');
    expect(chosenModelId(context)).toBe(DEFAULT_MODEL_ID);
  });

  it('carries the choice into workflow agents (as runBuilder copies the context)', async () => {
    const { RequestContext } = await import('@mastra/core/request-context');
    const { chosenModelId, MODEL_CONTEXT_KEY } = await import('./models');
    const parent = new RequestContext();
    parent.set(MODEL_CONTEXT_KEY, 'anthropic/claude-opus-5-5');
    const child = new RequestContext();
    for (const [key, value] of parent.entries()) child.set(key, value);
    expect(chosenModelId(child)).toBe('anthropic/claude-opus-5-5');
  });
});

describe('model lookup without a key', () => {
  it('uses a placeholder instead of throwing, and never the shared key when sign-in is on', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { RequestContext, MASTRA_NORMALIZED_USER_KEY } = await import('@mastra/core/request-context');
    const { KeyStore } = await import('../auth/key-store');
    const { deriveKey } = await import('../auth/secrets');
    const { configureUserKeys } = await import('./user-keys');
    const { factoryModel, MISSING_KEY_PLACEHOLDER } = await import('./models');

    const store = new KeyStore(join(mkdtempSync(join(tmpdir(), 'model-keys-')), 'keys.json'), deriveKey('k'.repeat(64), 'key-store'));
    configureUserKeys({ store, settingsUrl: 'http://factory.local/factory/settings' });
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-shared-must-not-be-used';
    try {
      const context = new RequestContext();
      context.set(MASTRA_NORMALIZED_USER_KEY, { id: 'gitlab:7' });
      expect(factoryModel({ requestContext: context })).toMatchObject({ apiKey: MISSING_KEY_PLACEHOLDER });
      store.set('gitlab:7', 'anthropic', 'sk-ant-own');
      expect(factoryModel({ requestContext: context })).toMatchObject({ apiKey: 'sk-ant-own' });
    } finally {
      configureUserKeys(null);
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  });
});

describe('trace identity', () => {
  it('comes from the verified user and the chosen model, never from request data', async () => {
    const { RequestContext, MASTRA_NORMALIZED_USER_KEY } = await import('@mastra/core/request-context');
    const { traceIdentity, MODEL_CONTEXT_KEY } = await import('./models');
    const context = new RequestContext();
    context.set('user', { id: 'spoofed' });
    context.set('userId', 'spoofed');
    expect(traceIdentity(context)).toEqual({ userId: 'local', model: 'anthropic/claude-sonnet-5-5' });

    context.set(MASTRA_NORMALIZED_USER_KEY, { id: 'gitlab:7', name: 'Alice' });
    context.set(MODEL_CONTEXT_KEY, 'anthropic/claude-opus-5-5');
    expect(traceIdentity(context)).toEqual({ userId: 'gitlab:7', userName: 'Alice', model: 'anthropic/claude-opus-5-5' });
  });
});

describe('security review', () => {
  it('parses merge request references', async () => {
    const { parseMergeRequestRef } = await import('../integrations/gitlab');
    expect(parseMergeRequestRef('12')).toEqual({ iid: 12, projectPath: null });
    expect(parseMergeRequestRef('!7')).toEqual({ iid: 7, projectPath: null });
    expect(parseMergeRequestRef('https://gitlab.com/factory-group/test-plant-site/-/merge_requests/3/diffs')).toEqual({
      iid: 3,
      projectPath: 'factory-group/test-plant-site',
    });
    expect(parseMergeRequestRef('the latest one')).toBeNull();
    expect(parseMergeRequestRef('https://gitlab.com/factory-group/test-plant-site/-/issues/3')).toBeNull();
  });

  it('recognizes infrastructure files', async () => {
    const { isInfraPath } = await import('./security');
    for (const path of ['infra/app.ts', 'cdk.json', 'main.tf', 'terraform/vars.tfvars', '.gitlab-ci.yml', '.github/workflows/deploy.yml', 'scripts/deploy.sh', 'Dockerfile', 'k8s/deployment.yaml', 'iam/site-policy.json', 'policies/bucket.json']) {
      expect(isInfraPath(path), path).toBe(true);
    }
    for (const path of ['src/pages/index.astro', 'src/infrastructure.md', 'README.md', 'package.json', 'scripts/tokens.mjs']) {
      expect(isInfraPath(path), path).toBe(false);
    }
  });

  it('collects a merge request through the GitLab API, infrastructure first', async () => {
    const { collectReviewInput, reviewPrompt } = await import('./security');
    const files: Record<string, string> = {
      'src/pages/index.astro': '<h1>Hi</h1>\n',
      'infra/app.ts': "new Bucket(stack, 'B', { publicReadAccess: true });\n",
      'package.json': '{"name":"x"}',
      'package-lock.json': '{"lockfileVersion":3}',
      'AGENTS.md': '# Conventions',
    };
    const fetchImpl = async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/merge_requests/4/diffs')) {
        return Response.json([
          { old_path: 'src/pages/index.astro', new_path: 'src/pages/index.astro', diff: '+<h1>Hi</h1>', new_file: false, renamed_file: false, deleted_file: false },
          { old_path: 'infra/app.ts', new_path: 'infra/app.ts', diff: '+publicReadAccess: true', new_file: false, renamed_file: false, deleted_file: false },
          { old_path: 'package.json', new_path: 'package.json', diff: '+"left-pad"', new_file: false, renamed_file: false, deleted_file: false },
          { old_path: 'old.txt', new_path: 'old.txt', diff: '-gone', new_file: false, renamed_file: false, deleted_file: true },
        ]);
      }
      if (pathname.includes('/repository/files/')) {
        expect(searchParams.get('ref')).toBe('headsha123');
        const path = decodeURIComponent(pathname.split('/repository/files/')[1].replace(/\/raw$/, ''));
        return path in files ? new Response(files[path]) : new Response('{}', { status: 404 });
      }
      if (pathname.endsWith('/repository/tree')) return Response.json(Object.keys(files).map(path => ({ path, name: path, type: 'blob' })));
      return new Response('{}', { status: 404 });
    };
    const gitlab = createGitLabClient({ url: 'https://gitlab.com', token: 't', groupId: '1' }, fetchImpl);
    const audits: string[] = [];
    const input = await collectReviewInput(gitlab, 7, { iid: 4, sha: 'headsha123' }, async (pkg, lock) => {
      audits.push(`${pkg}|${lock}`);
      return 'npm audit: 1 high.';
    });

    expect(input.infraFiles).toEqual(['infra/app.ts']);
    expect(input.diff.indexOf('infra/app.ts [INFRASTRUCTURE]')).toBeLessThan(input.diff.indexOf('src/pages/index.astro'));
    expect(input.fileContents.map(file => file.path)).toEqual(['infra/app.ts', 'src/pages/index.astro', 'package.json']);
    expect(audits).toEqual(['{"name":"x"}|{"lockfileVersion":3}']);
    expect(input.agentsMd).toBe('# Conventions');

    const prompt = reviewPrompt(input, { iid: 4, title: 'Add hero', targetBranch: 'develop' }, 'group/any-repo');
    expect(prompt).toContain('into develop');
    expect(prompt.indexOf('## Infrastructure changes (review these line by line)')).toBeLessThan(prompt.indexOf('## All changed files'));
    expect(prompt).toContain('publicReadAccess: true');
  });

  it('summarizes npm audit output', async () => {
    const { summarizeNpmAudit } = await import('./security');
    expect(summarizeNpmAudit(JSON.stringify({ metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } }))).toMatch(/no known vulnerabilities/);
    const report = summarizeNpmAudit(
      JSON.stringify({
        metadata: { vulnerabilities: { high: 1, moderate: 2, total: 3 } },
        vulnerabilities: { lodash: { severity: 'high', isDirect: true, via: [{ title: 'Prototype Pollution' }], fixAvailable: true } },
      }),
    );
    expect(report).toContain('1 high, 2 moderate');
    expect(report).toContain('- lodash (high, direct, fix available): Prototype Pollution');
    expect(summarizeNpmAudit('not json')).toMatch(/could not be run/);
  });

  it('formats the report: infrastructure first, then the rest most severe first', async () => {
    const { formatSecurityReview } = await import('./security');
    const text = formatSecurityReview(
      {
        verdict: 'blocking',
        summary: 'A token is committed.',
        findings: [
          { area: 'content', severity: 'low', title: 'Missing rel', file: 'src/pages/index.astro', line: 12, detail: 'Opens a new tab.', recommendation: 'Add rel="noopener noreferrer".' },
          { area: 'secrets', severity: 'critical', title: 'GitLab token in code', file: 'src/data/site.json', line: null, detail: 'Anyone can read it.', recommendation: 'Remove and rotate it.' },
          { area: 'infrastructure', severity: 'high', title: 'Bucket policy allows writes', file: 'infra/app.ts', line: 30, detail: 'Anyone can upload.', recommendation: 'Grant read only.' },
        ],
      },
      { headSha: 'abcdef1234567890', requestedBy: 'Alice', truncated: true, infraFiles: ['infra/app.ts'] },
    );
    expect(text.indexOf('🏗️ Infrastructure and pipeline** (1 file changed)')).toBeLessThan(text.indexOf('Bucket policy allows writes'));
    expect(text.indexOf('Bucket policy allows writes')).toBeLessThan(text.indexOf('**Other findings**'));
    expect(text.indexOf('CRITICAL')).toBeLessThan(text.indexOf('LOW'));
    expect(text).toContain('⛔ Fix before merging');
    expect(text).toContain('`src/pages/index.astro` line 12');
    expect(text).toContain('Reviewed commit abcdef12');
    expect(text).toContain('requested by Alice');
    expect(text).toContain('parts of the diff were not reviewed');
  });

  it('posts the review as a merge request comment', async () => {
    const requests: { url: string; body: string }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push({ url, body: String(init?.body) });
      return Response.json({ id: 99 });
    };
    const gitlab = createGitLabClient({ url: 'https://gitlab.com', token: 't', groupId: '1' }, fetchImpl);
    expect(await gitlab.commentOnMergeRequest(7, 3, '### 🔒 Security review')).toBe(99);
    expect(requests[0].url).toBe('https://gitlab.com/api/v4/projects/7/merge_requests/3/notes');
    expect(JSON.parse(requests[0].body)).toEqual({ body: '### 🔒 Security review' });
  });
});

describe('local models', () => {
  it('runs the chat locally but keeps workflow agents on Claude', async () => {
    const { RequestContext } = await import('@mastra/core/request-context');
    const { factoryModel, workModel, traceIdentity, MODEL_CONTEXT_KEY, DEFAULT_MODEL_ID, isFactoryModel } = await import('./models');
    const context = new RequestContext();
    context.set(MODEL_CONTEXT_KEY, 'ollama/qwen3:8b');

    expect(factoryModel({ requestContext: context })).toMatchObject({ id: 'ollama/qwen3:8b', url: 'http://localhost:11434/v1' });
    expect(workModel({ requestContext: context })).toMatchObject({ id: DEFAULT_MODEL_ID });
    expect(traceIdentity(context, 'chat').model).toBe('ollama/qwen3:8b');
    expect(traceIdentity(context, 'work').model).toBe(DEFAULT_MODEL_ID);

    // Only models defined in models.ts.
    expect(isFactoryModel('ollama/qwen3:8b')).toBe(true);
    expect(isFactoryModel('ollama/llama2:7b')).toBe(false);
  });

  it('stops workflows early, with a clear message, when there is no Anthropic key', async () => {
    const { RequestContext } = await import('@mastra/core/request-context');
    const { requireAnthropicKey } = await import('./models');
    const previous = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      expect(() => requireAnthropicKey(new RequestContext())).toThrow(/Set ANTHROPIC_API_KEY/);
    } finally {
      if (previous !== undefined) process.env.ANTHROPIC_API_KEY = previous;
    }
  });
});
