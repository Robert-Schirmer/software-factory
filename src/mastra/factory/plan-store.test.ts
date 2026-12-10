import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RequestContext, MASTRA_NORMALIZED_USER_KEY } from '@mastra/core/request-context';
import { PlanNotFoundError, PlanStore, planOwner } from './plan-store';
import type { ChangePlan } from '../schemas';

const plan: ChangePlan = {
  summary: 'Add a phone number to the footer',
  highlights: ['The footer shows the phone number'],
  source: 'request',
  files: [{ path: 'src/components/Footer.astro', action: 'modify', reason: 'Add the number' }],
  pagesAffected: ['/'],
  touchesProtectedFiles: false,
  dependencies: [],
  visualCheck: false,
};
const entry = { owner: 'gitlab:8', projectPath: 'group/site', request: 'add our phone number', plan };
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'plan-store-')), 'change-plans.json');

describe('PlanStore', () => {
  it('returns the saved plan to its owner, and keeps it across restarts', () => {
    const path = tempPath();
    const id = new PlanStore(path).save(entry);
    expect(new PlanStore(path).get(id, 'gitlab:8')).toMatchObject(entry);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toContain(id);
  });

  it("doesn't return another person's plan, an unknown ID or an expired plan", () => {
    const store = new PlanStore(tempPath());
    const created = new Date('2026-12-01T00:00:00Z');
    const id = store.save(entry, created);
    expect(() => store.get(id, 'gitlab:9', created)).toThrow(PlanNotFoundError);
    expect(() => store.get('nope', 'gitlab:8', created)).toThrow(PlanNotFoundError);
    expect(store.get(id, 'gitlab:8', new Date('2026-12-07T23:00:00Z'))).toBeTruthy();
    expect(() => store.get(id, 'gitlab:8', new Date('2026-12-08T01:00:00Z'))).toThrow(PlanNotFoundError);
  });

  it('drops expired plans when saving new ones', () => {
    const path = tempPath();
    const store = new PlanStore(path);
    const old = store.save(entry, new Date('2026-11-01T00:00:00Z'));
    store.save(entry, new Date('2026-12-01T00:00:00Z'));
    expect(readFileSync(path, 'utf8')).not.toContain(old);
  });
});

describe('planOwner', () => {
  it('is the verified user, or the local user without sign-in', () => {
    const signedIn = new RequestContext();
    signedIn.set(MASTRA_NORMALIZED_USER_KEY, { id: 'gitlab:8' });
    expect(planOwner(signedIn)).toBe('gitlab:8');
    expect(planOwner(new RequestContext())).toBe('local');
  });
});
