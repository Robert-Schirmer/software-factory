import { hkdfSync } from 'node:crypto';

/**
 * FACTORY_SECRET is the one master secret for the login system. Separate keys
 * are derived from it for each purpose, so a session-signing key can never
 * decrypt stored API keys or the other way round.
 */
export class FactorySecretError extends Error {
  override name = 'FactorySecretError';
}

const MIN_SECRET_LENGTH = 32;

export function factorySecret(env: Record<string, string | undefined> = process.env): string {
  const secret = env.FACTORY_SECRET?.trim();
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new FactorySecretError(
      `FACTORY_SECRET must be set to at least ${MIN_SECRET_LENGTH} random characters (generate one with \`openssl rand -hex 32\`).`,
    );
  }
  return secret;
}

export function deriveKey(secret: string, purpose: 'session' | 'key-store' | 'csrf'): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'software-factory', `software-factory/${purpose}/v1`, 32));
}
