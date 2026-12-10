import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * Each person's API keys, entered on the factory's settings page.
 *
 * Stored in one JSON file on this machine (FACTORY_DATA_DIR, default
 * ~/.software-factory/user-keys.json, mode 0600). Every key is encrypted with
 * AES-256-GCM under a key derived from FACTORY_SECRET; only the last 4
 * characters are kept in clear, to show on the settings page.
 */

export type KeyKind = 'anthropic' | 'figma';

type StoredKey = { iv: string; tag: string; data: string; last4: string; updatedAt: string };
type StoreFile = { version: 1; users: Record<string, Partial<Record<KeyKind, StoredKey>>> };

export type KeyInfo = { last4: string; updatedAt: string };

export function keyStorePath(env: Record<string, string | undefined> = process.env): string {
  const dir = env.FACTORY_DATA_DIR?.trim() ? resolve(env.FACTORY_DATA_DIR.trim()) : join(homedir(), '.software-factory');
  return join(dir, 'user-keys.json');
}

export class KeyStore {
  constructor(
    private readonly path: string,
    private readonly encryptionKey: Buffer,
  ) {}

  private read(): StoreFile {
    if (!existsSync(this.path)) return { version: 1, users: {} };
    return JSON.parse(readFileSync(this.path, 'utf8')) as StoreFile;
  }

  private write(store: StoreFile): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.path);
    chmodSync(this.path, 0o600);
  }

  set(userId: string, kind: KeyKind, value: string): KeyInfo {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    // Bind the ciphertext to its user and kind, so entries can't be swapped between users.
    cipher.setAAD(Buffer.from(`${userId}\0${kind}`));
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const entry: StoredKey = {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
      last4: value.slice(-4),
      updatedAt: new Date().toISOString(),
    };
    const store = this.read();
    store.users[userId] = { ...store.users[userId], [kind]: entry };
    this.write(store);
    return { last4: entry.last4, updatedAt: entry.updatedAt };
  }

  get(userId: string, kind: KeyKind): string | null {
    const entry = this.read().users[userId]?.[kind];
    if (!entry) return null;
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, Buffer.from(entry.iv, 'base64'));
    decipher.setAAD(Buffer.from(`${userId}\0${kind}`));
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8');
  }

  info(userId: string): Partial<Record<KeyKind, KeyInfo>> {
    const entries = this.read().users[userId] ?? {};
    return Object.fromEntries(
      Object.entries(entries).map(([kind, entry]) => [kind, { last4: entry!.last4, updatedAt: entry!.updatedAt }]),
    ) as Partial<Record<KeyKind, KeyInfo>>;
  }

  remove(userId: string, kind: KeyKind): void {
    const store = this.read();
    if (!store.users[userId]?.[kind]) return;
    delete store.users[userId][kind];
    this.write(store);
  }
}
