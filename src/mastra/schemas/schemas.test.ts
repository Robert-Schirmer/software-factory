import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ChangePlanSchema,
  DesignSpecSchema,
  DesignTokensSchema,
  DivergencesSchema,
  PROTECTED_PATHS,
  RouteSchema,
  SitePlanSchema,
  SiteStateSchema,
  SlugSchema,
  isProtectedPath,
  parseFrameName,
} from './index';

const TEMPLATE = new URL('../../../templates/astro-site/', import.meta.url);
const readTemplate = (path: string) => readFileSync(new URL(path, TEMPLATE), 'utf8');
const readTemplateJson = (path: string) => JSON.parse(readTemplate(path));

const SHA = 'a'.repeat(40);

describe('template files match the factory schemas', () => {
  it('.factory/site.json', () => {
    expect(SiteStateSchema.parse(readTemplateJson('.factory/site.json')).slug).toBe('example-site');
  });

  it('.factory/site-plan.json', () => {
    expect(() => SitePlanSchema.parse(readTemplateJson('.factory/site-plan.json'))).not.toThrow();
  });

  it('src/styles/tokens.json', () => {
    expect(() => DesignTokensSchema.parse(readTemplateJson('src/styles/tokens.json'))).not.toThrow();
  });

  it('protected paths match the list in AGENTS.md', () => {
    const agentsMd = readTemplate('AGENTS.md');
    const section = agentsMd.split('## Protected files')[1].split('\n## ')[0];
    const listed = [...section.matchAll(/^- `([^`]+)`/gm)].map(match => match[1]);
    expect(listed.sort()).toEqual([...PROTECTED_PATHS].sort());
  });

  it('slug rule matches the check in infra/app.ts', () => {
    const infra = readTemplate('infra/app.ts');
    for (const slug of ['example-site', 'a', 'acme-dental-2', 'Bad', '-bad', 'bad-', 'x'.repeat(43)]) {
      const infraRegex = new RegExp(infra.match(/if \(!\/(.+)\/\.test\(site\.slug\)\)/)![1]);
      expect(SlugSchema.safeParse(slug).success, slug).toBe(infraRegex.test(slug));
    }
  });
});

describe('SiteStateSchema', () => {
  const base = { slug: 'acme', name: 'Acme', designSource: 'brief', siteUrl: null, figma: null, lastReconciledSha: null };

  it('accepts a Figma-linked site with URL and SHA', () => {
    const state = SiteStateSchema.parse({
      ...base,
      designSource: 'both',
      siteUrl: 'http://bucket.s3-website-us-east-1.amazonaws.com',
      figma: { fileKey: 'abc123', fileUrl: 'https://www.figma.com/design/abc123/Acme' },
      lastReconciledSha: SHA,
    });
    expect(state.figma?.fileKey).toBe('abc123');
  });

  it('requires figma exactly when the design source uses Figma', () => {
    expect(SiteStateSchema.safeParse({ ...base, designSource: 'figma' }).success).toBe(false);
    expect(
      SiteStateSchema.safeParse({ ...base, figma: { fileKey: 'k', fileUrl: 'https://www.figma.com/design/k/x' } }).success,
    ).toBe(false);
  });

  it('rejects short SHAs and bad slugs', () => {
    expect(SiteStateSchema.safeParse({ ...base, lastReconciledSha: 'abc123' }).success).toBe(false);
    expect(SiteStateSchema.safeParse({ ...base, slug: 'Acme Dental' }).success).toBe(false);
  });
});

describe('DesignTokensSchema', () => {
  const tokens = readTemplateJson('src/styles/tokens.json');

  it('rejects values that would break out of the generated CSS', () => {
    const bad = { ...tokens, color: { ...tokens.color, primary: 'red; } body { display: none' } };
    expect(DesignTokensSchema.safeParse(bad).success).toBe(false);
  });

  it('requires the color tokens the layout uses', () => {
    const { border: _border, ...color } = tokens.color;
    const result = DesignTokensSchema.safeParse({ ...tokens, color });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('color.border is required');
  });

  it('rejects unknown token groups', () => {
    expect(DesignTokensSchema.safeParse({ ...tokens, shadow: { md: '0 1px 2px #000' } }).success).toBe(false);
  });
});

describe('DesignSpecSchema', () => {
  it('accepts a spec keyed by node ID', () => {
    const spec = DesignSpecSchema.parse({
      fileKey: 'abc123',
      fileName: 'Acme',
      version: '2210581734',
      lastModified: '2026-11-30T10:00:00Z',
      palette: [{ hex: '#243c2d', textUses: 20, fillUses: 2 }],
      typography: [{ family: 'Lora', weight: 400, size: 82, uses: 1 }],
      frames: {
        '1:2': {
          id: '1:2',
          name: 'Home / Desktop',
          page: 'Home',
          breakpoint: 'desktop',
          width: 1440,
          height: 3200,
          nodes: {
            '1:3': { id: '1:3', parentId: '1:2', type: 'TEXT', name: 'Headline', text: 'Welcome' },
            'I1:4;5:6': { id: 'I1:4;5:6', parentId: '1:2', type: 'INSTANCE', name: 'Button', componentId: '5:6' },
          },
        },
      },
      components: { '5:6': { id: '5:6', name: 'Button' } },
    });
    expect(spec.frames['1:2'].nodes['1:3'].text).toBe('Welcome');
  });

  it('rejects malformed node IDs', () => {
    expect(
      DesignSpecSchema.shape.frames.safeParse({
        'frame-1': { id: 'frame-1', name: 'x', page: 'x', breakpoint: 'desktop', width: 1, height: 1, nodes: {} },
      }).success,
    ).toBe(false);
  });
});

describe('parseFrameName', () => {
  it.each([
    ['Home / Desktop', { page: 'Home', breakpoint: 'desktop' }],
    ['Pricing/Mobile', { page: 'Pricing', breakpoint: 'mobile' }],
    ['About us / tablet', { page: 'About us', breakpoint: 'tablet' }],
    ['Contact / Phone', { page: 'Contact', breakpoint: 'mobile' }],
  ])('%s', (name, expected) => {
    expect(parseFrameName(name)).toEqual(expected);
  });

  it.each(['Home', 'Home / Watch', ' / Desktop', 'Home / Desktop / v2'])('rejects %s', name => {
    expect(parseFrameName(name)).toBeNull();
  });
});

describe('SitePlanSchema', () => {
  const home = { route: '/', file: 'src/pages/index.astro', title: 'Home', sections: ['hero'] };

  it.each(['/', '/about', '/about/', '/services/design'])('accepts route %s', route => {
    expect(RouteSchema.safeParse(route).success).toBe(true);
  });

  it.each(['', 'about', '/About', '/about us', '//', '/a//b'])('rejects route %s', route => {
    expect(RouteSchema.safeParse(route).success).toBe(false);
  });

  it('requires a home page and unique routes', () => {
    const about = { route: '/about', file: 'src/pages/about.astro', title: 'About', sections: [] };
    expect(SitePlanSchema.safeParse({ pages: [about], components: [] }).success).toBe(false);
    expect(SitePlanSchema.safeParse({ pages: [home, about, about], components: [] }).success).toBe(false);
    expect(SitePlanSchema.safeParse({ pages: [home, about], components: [] }).success).toBe(true);
  });
});

describe('ChangePlanSchema', () => {
  const plan = {
    summary: 'Add an FAQ page',
    source: 'request',
    files: [
      { path: 'src/pages/faq.astro', action: 'create', reason: 'New page' },
      { path: 'src/data/site.json', action: 'modify', reason: 'Add FAQ to navigation' },
    ],
    pagesAffected: ['/faq'],
    touchesProtectedFiles: false,
  };

  it('accepts a content-only change', () => {
    expect(ChangePlanSchema.safeParse(plan).success).toBe(true);
  });

  it('flags protected files that are not declared', () => {
    const withInfra = { ...plan, files: [...plan.files, { path: 'infra/app.ts', action: 'modify', reason: 'Add CDN' }] };
    expect(ChangePlanSchema.safeParse(withInfra).success).toBe(false);
    expect(ChangePlanSchema.safeParse({ ...withInfra, touchesProtectedFiles: true }).success).toBe(true);
  });

  it('rejects paths outside the repo', () => {
    const escape = { ...plan, files: [{ path: '../other-repo/file', action: 'modify', reason: 'x' }] };
    expect(ChangePlanSchema.safeParse(escape).success).toBe(false);
  });
});

describe('isProtectedPath', () => {
  it.each(['infra/app.ts', './infra/app.ts', 'cdk.json', '.gitlab-ci.yml', 'scripts/deploy.sh', 'astro.config.mjs'])(
    '%s is protected',
    path => expect(isProtectedPath(path)).toBe(true),
  );

  it.each(['src/pages/index.astro', 'scripts/tokens.mjs', 'infrastructure.md', 'src/infra/x.ts'])('%s is not protected', path =>
    expect(isProtectedPath(path)).toBe(false),
  );
});

describe('DivergencesSchema', () => {
  it('accepts recorded divergences', () => {
    expect(
      DivergencesSchema.safeParse([
        { nodeId: '1:3', description: 'Headline wording changed on request', figmaVersion: '2210581734', recordedAt: '2026-11-30T10:00:00Z' },
      ]).success,
    ).toBe(true);
  });
});
