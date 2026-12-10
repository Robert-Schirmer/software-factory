import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { keyStorePath } from './key-store';

/**
 * Sessions revoked by signing out, until they would have expired anyway.
 * A signed session stays valid until it expires, so signing out records its ID
 * here; both the gateway and the Mastra server (auth/provider.ts) refuse it.
 */
export class RevokedSessions {
  private revoked = new Map<string, number>();

  constructor(private readonly path: string) {
    if (existsSync(path)) {
      const entries = JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>;
      for (const [sid, exp] of Object.entries(entries)) this.revoked.set(sid, exp);
    }
  }

  static defaultPath(env: Record<string, string | undefined> = process.env): string {
    return join(dirname(keyStorePath(env)), 'revoked-sessions.json');
  }

  isRevoked(sid: string): boolean {
    return this.revoked.has(sid);
  }

  /** Revokes a session until its expiry (unix seconds). Expired entries are dropped. */
  revoke(sid: string, exp: number, now = Date.now()): void {
    this.revoked.set(sid, exp);
    for (const [id, expiry] of this.revoked) if (expiry * 1000 <= now) this.revoked.delete(id);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(Object.fromEntries(this.revoked))}\n`, { mode: 0o600 });
    renameSync(temp, this.path);
  }
}
