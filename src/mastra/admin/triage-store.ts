import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { keyStorePath } from '../auth/key-store';

/**
 * The factory's own review of each piece of feedback: a status and a note.
 * Mastra's feedback records only know "needs review" and "reviewed", so the
 * factory keeps "not applicable" and the notes here, next to its other data,
 * and mirrors the status to Mastra (see feedback-admin.ts) so Studio agrees.
 */

export const TRIAGE_STATUSES = ['needs-review', 'reviewed', 'not-applicable'] as const;
export type TriageStatus = (typeof TRIAGE_STATUSES)[number];

export type Triage = {
  status: TriageStatus;
  note: string;
  updatedAt: string;
  updatedBy: string;
};

export const MAX_NOTE_LENGTH = 4000;

export class TriageStore {
  private entries = new Map<string, Triage>();

  constructor(private readonly path: string) {
    if (existsSync(path)) {
      const stored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Triage>;
      for (const [feedbackId, triage] of Object.entries(stored)) this.entries.set(feedbackId, triage);
    }
  }

  static defaultPath(env: Record<string, string | undefined> = process.env): string {
    return join(dirname(keyStorePath(env)), 'feedback-triage.json');
  }

  get(feedbackId: string): Triage | null {
    return this.entries.get(feedbackId) ?? null;
  }

  set(feedbackId: string, update: { status: TriageStatus; note: string; by: string }, now = new Date()): Triage {
    const triage: Triage = {
      status: update.status,
      note: update.note.slice(0, MAX_NOTE_LENGTH),
      updatedAt: now.toISOString(),
      updatedBy: update.by,
    };
    this.entries.set(feedbackId, triage);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(Object.fromEntries(this.entries), null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.path);
    return triage;
  }
}
