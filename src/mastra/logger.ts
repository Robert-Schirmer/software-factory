import { ConsoleLogger, LogLevel } from '@mastra/core/logger';

/**
 * Model errors that are expected and already shown to the person in the chat,
 * so they're logged as warnings, not errors: the person's own Anthropic
 * account is out of credit. Mastra logs every failed model call as
 * "Upstream LLM API error" at error level; everything else stays an error.
 */
const EXPECTED_MODEL_ERRORS = [/credit balance is too low/i];

export function isExpectedModelError(args: unknown[]): boolean {
  const meta = args[0] as { error?: unknown } | undefined;
  const error = meta?.error as { message?: unknown; name?: unknown } | undefined;
  const message = typeof error?.message === 'string' ? error.message : '';
  return EXPECTED_MODEL_ERRORS.some(pattern => pattern.test(message));
}

type ConsoleLoggerOptions = ConstructorParameters<typeof ConsoleLogger>[0];
type AdapterContext = Parameters<ConsoleLogger['__attachObservability']>[0];

/** Mastra's default console logger, with expected model errors downgraded to warnings (console and traces). */
export class FactoryLogger extends ConsoleLogger {
  #options: ConsoleLoggerOptions;
  #adapter?: AdapterContext;

  constructor(options: ConsoleLoggerOptions = {}) {
    super(options);
    this.#options = options;
  }

  override __attachObservability(ctx: AdapterContext) {
    this.#adapter = ctx;
    super.__attachObservability(ctx);
  }

  override child(componentOrBindings?: Parameters<ConsoleLogger['child']>[0]) {
    type Component = ConsoleLoggerOptions extends { component?: infer C } ? C : never;
    const component = (
      typeof componentOrBindings === 'string' ? componentOrBindings : ((componentOrBindings as { component?: string } | undefined)?.component ?? this.component)
    ) as Component;
    const child = new FactoryLogger({ ...this.#options, level: this.level, component });
    if (this.#adapter) child.__attachObservability(this.#adapter);
    return child;
  }

  override error(message: string, ...args: unknown[]) {
    if (isExpectedModelError(args)) return this.warn(message, ...args);
    return super.error(message, ...args);
  }
}

/** Same level as Mastra's default: warnings and up in production, info in development. */
export const factoryLogger = () =>
  new FactoryLogger({
    name: 'Mastra',
    level: process.env.NODE_ENV === 'production' && process.env.MASTRA_DEV !== 'true' ? LogLevel.WARN : LogLevel.INFO,
  });
