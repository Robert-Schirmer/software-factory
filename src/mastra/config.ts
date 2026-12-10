import { z } from 'zod';

/**
 * Factory configuration from environment variables (.env). Everything is optional
 * at startup, so the factory runs before all integrations are set up. Code that
 * needs an integration calls `requireGitLab()`, which explains what's missing.
 *
 * Per-person keys (Anthropic, Figma) aren't here: they're chosen per request
 * from the signed-in Studio user (see factory/user-keys.ts).
 * AWS credentials are deliberately absent: deploys run in GitLab CI/CD, never here.
 */
const optional = z
  .string()
  .optional()
  .transform(value => (value?.trim() ? value.trim() : undefined));

const EnvSchema = z.object({
  GITLAB_URL: optional.pipe(z.url().optional()),
  GITLAB_TOKEN: optional,
  GITLAB_GROUP_ID: optional,
});

export type GitLabConfig = { url: string; token: string; groupId: string };

export type FactoryConfig = {
  gitlab: GitLabConfig | null;
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: Record<string, string | undefined> = process.env): FactoryConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(`Invalid factory configuration: ${z.prettifyError(parsed.error)}`);
  }
  const vars = parsed.data;
  return {
    gitlab:
      vars.GITLAB_TOKEN && vars.GITLAB_GROUP_ID
        ? { url: vars.GITLAB_URL ?? 'https://gitlab.com', token: vars.GITLAB_TOKEN, groupId: vars.GITLAB_GROUP_ID }
        : null,
  };
}

export function requireGitLab(config: FactoryConfig): GitLabConfig {
  if (!config.gitlab) {
    throw new ConfigError(
      'GitLab is not configured. Set GITLAB_TOKEN (personal access token of the factory service account, Developer in the group) and GITLAB_GROUP_ID in .env.',
    );
  }
  return config.gitlab;
}
