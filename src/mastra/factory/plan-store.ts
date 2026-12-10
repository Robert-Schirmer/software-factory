import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { keyStorePath } from '../auth/key-store';
import { LOCAL_OWNER } from '../auth/owner';
import { ChangePlanSchema } from '../schemas';
import { signedInUserId } from './user-keys';

/**
 * Change plans from plan_site_change, kept on the server so update-site applies
 * exactly the plan the person saw and approved. The Site Manager only passes
 * the plan's ID; it can't edit the plan (including which protected files it
 * may change) on the way to the builder.
 *
 * Each plan belongs to the person who asked for it and expires after a week.
 * Stored next to the factory's other data (FACTORY_DATA_DIR).
 */

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const StoredPlanSchema = z.object({
  owner: z.string(),
  projectPath: z.string(),
  request: z.string(),
  plan: ChangePlanSchema,
  createdAt: z.string(),
});
export type StoredPlan = z.infer<typeof StoredPlanSchema>;

export class PlanNotFoundError extends Error {
  constructor() {
    super('This change plan was not found or has expired. Run plan_site_change again and get the new plan approved.');
    this.name = 'PlanNotFoundError';
  }
}

export class PlanStore {
  private plans = new Map<string, StoredPlan>();

  constructor(private readonly path: string) {
    if (!existsSync(path)) return;
    const stored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    for (const [id, entry] of Object.entries(stored)) {
      const parsed = StoredPlanSchema.safeParse(entry);
      if (parsed.success) this.plans.set(id, parsed.data);
    }
  }

  static defaultPath(env: Record<string, string | undefined> = process.env): string {
    return join(dirname(keyStorePath(env)), 'change-plans.json');
  }

  save(entry: Omit<StoredPlan, 'createdAt'>, now = new Date()): string {
    const id = randomUUID();
    this.prune(now);
    this.plans.set(id, { ...entry, createdAt: now.toISOString() });
    this.write();
    return id;
  }

  /** The plan, only for the person who created it and only before it expires. */
  get(id: string, owner: string, now = new Date()): StoredPlan {
    const entry = this.plans.get(id);
    if (!entry || entry.owner !== owner || isExpired(entry, now)) throw new PlanNotFoundError();
    return entry;
  }

  private prune(now: Date) {
    for (const [id, entry] of this.plans) if (isExpired(entry, now)) this.plans.delete(id);
  }

  private write() {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(Object.fromEntries(this.plans), null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.path);
  }
}

const isExpired = (entry: StoredPlan, now: Date) => now.getTime() - Date.parse(entry.createdAt) > MAX_AGE_MS;

let store: PlanStore | null = null;
export function planStore(): PlanStore {
  store ??= new PlanStore(PlanStore.defaultPath());
  return store;
}

/**
 * Who a plan belongs to: the verified signed-in user, or the single local user.
 * With sign-in on, runs without a verified user already fail at
 * requireAnthropicKey, before any plan is saved or read.
 */
export function planOwner(requestContext: RequestContext | undefined): string {
  return signedInUserId(requestContext) ?? LOCAL_OWNER;
}
