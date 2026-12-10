import { describe, expect, it } from 'vitest';
import { ChangePlanOutputSchema, formatChangePlan, toBlueprint, toChangePlan } from './blueprint';
import { ChangePlanSchema, NPM_PACKAGE_NAME } from '../schemas';
import { addDependencies } from './checks';

const output = {
  summary: 'Animate the home page sections on scroll',
  highlights: ['Sections slide in as you scroll'],
  files: [
    { path: 'src/pages/index.astro', action: 'modify' as const, reason: 'Add scroll animations' },
    { path: 'package.json', action: 'modify' as const, reason: 'Add GSAP' },
    { path: 'package-lock.json', action: 'modify' as const, reason: 'Lock GSAP' },
  ],
  pagesAffected: ['/'],
  touchesProtectedFiles: true,
  dependencies: [{ name: 'gsap', reason: 'Scroll-triggered animations' }],
  visualCheck: false,
  outOfScope: null,
};

describe('libraries in change plans', () => {
  it("are installed by the factory: package files leave the plan, and it isn't an infrastructure change", () => {
    const plan = toChangePlan(ChangePlanOutputSchema.parse(output));
    expect(plan.files.map(file => file.path)).toEqual(['src/pages/index.astro']);
    expect(plan.touchesProtectedFiles).toBe(false);
    expect(plan.dependencies).toEqual([{ name: 'gsap', reason: 'Scroll-triggered animations' }]);
    const markdown = formatChangePlan(plan);
    expect(markdown).toContain('**New libraries (1)**\n- `gsap`: Scroll-triggered animations');
    expect(markdown).not.toContain('infrastructure');
  });

  it('still flags real infrastructure changes', () => {
    const plan = toChangePlan({ ...output, files: [...output.files, { path: 'infra/app.ts', action: 'modify', reason: 'CDN' }] });
    expect(plan.touchesProtectedFiles).toBe(true);
    expect(plan.files.map(file => file.path)).toEqual(['src/pages/index.astro', 'infra/app.ts']);
  });

  it('only accepts plain npm package names, at most three', () => {
    for (const name of ['gsap', '@splidejs/splide', 'lenis', 'swiper', 'lottie-web']) expect(NPM_PACKAGE_NAME.test(name)).toBe(true);
    for (const name of ['gsap@3', 'git+https://x.example/a.git', 'file:../x', '../x', '-g', 'GSAP', 'https://x.example/a.tgz', '@scope', ''])
      expect(NPM_PACKAGE_NAME.test(name)).toBe(false);
    expect(() => toChangePlan({ ...output, dependencies: [{ name: 'gsap@latest', reason: 'x' }] })).toThrow();
    const four = ['a', 'b', 'c', 'd'].map(name => ({ name, reason: 'x' }));
    expect(ChangePlanSchema.safeParse({ ...toChangePlan(output), dependencies: four }).success).toBe(false);
  });

  it('plans stored before libraries and visual checks existed still load, without a visual check', () => {
    const { dependencies: _dependencies, visualCheck: _visualCheck, ...old } = toChangePlan(output);
    expect(ChangePlanSchema.parse(old)).toMatchObject({ dependencies: [], visualCheck: false });
  });

  it('carries the visual check decision and shows it in the plan only when on', () => {
    expect(formatChangePlan(toChangePlan(output))).not.toContain('Visual check');
    const large = toChangePlan({ ...output, visualCheck: true });
    expect(large.visualCheck).toBe(true);
    expect(formatChangePlan(large)).toContain('**Visual check:**');
  });

  it('refuses invalid names before running npm', async () => {
    await expect(addDependencies('/nonexistent', [{ name: 'gsap@3' }])).rejects.toThrow('Not valid npm package names: gsap@3');
  });
});

describe('libraries in new-site blueprints', () => {
  it('are validated', () => {
    const blueprint = {
      brief: '# Brief',
      site: { name: 'Acme', description: 'Acme site', nav: [{ label: 'Home', href: '/' }], footer: '© Acme' },
      colors: ['background', 'foreground', 'primary', 'primary-foreground', 'muted', 'muted-foreground', 'border'].map(name => ({ name, value: '#000000' })),
      fonts: { heading: 'system-ui, sans-serif', body: 'system-ui, sans-serif' },
      radius: { sm: '0.25rem', md: '0.5rem', lg: '1rem' },
      pages: [{ route: '/', title: 'Home', sections: ['hero'], content: 'Hello' }],
    };
    expect(toBlueprint({ ...blueprint, dependencies: [{ name: 'lenis', reason: 'Smooth scrolling' }] }).dependencies).toEqual([{ name: 'lenis', reason: 'Smooth scrolling' }]);
    expect(() => toBlueprint({ ...blueprint, dependencies: [{ name: 'lenis@1', reason: 'x' }] })).toThrow(/dependencies/);
  });
});
