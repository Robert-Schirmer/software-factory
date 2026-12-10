import { afterEach, describe, expect, it, vi } from 'vitest';
import { LogLevel } from '@mastra/core/logger';
import { FactoryLogger, isExpectedModelError } from './logger';

const outOfCredit = Object.assign(new Error('Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'), {
  name: 'AI_APICallError',
});

function attached(logger: FactoryLogger) {
  const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logger.__attachObservability({
    resolveTraceFields: () => undefined,
    getLogSink: () => sink,
    options: { export: true, correlation: false },
  } as never);
  return sink;
}

afterEach(() => vi.restoreAllMocks());

describe('FactoryLogger', () => {
  it('logs an out-of-credit model error as a warning, on the console and in traces', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = new FactoryLogger({ name: 'Mastra', level: LogLevel.INFO });
    const sink = attached(logger);

    logger.error('Upstream LLM API error', { error: outOfCredit, runId: 'r1' });

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledOnce();
    expect(sink.error).not.toHaveBeenCalled();
    expect(sink.warn).toHaveBeenCalledWith('Upstream LLM API error', expect.anything());
  });

  it('keeps other errors as errors, also in child loggers', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger = new FactoryLogger({ name: 'Mastra', level: LogLevel.INFO });
    const sink = attached(logger);
    const child = logger.child('AGENT');

    child.error('Upstream LLM API error', { error: new Error('overloaded_error') });
    child.error('Upstream LLM API error', { error: outOfCredit });

    expect(child).toBeInstanceOf(FactoryLogger);
    expect(consoleError).toHaveBeenCalledOnce();
    expect(sink.error).toHaveBeenCalledOnce();
    expect(sink.warn).toHaveBeenCalledOnce();
  });

  it('recognizes only the expected errors', () => {
    expect(isExpectedModelError([{ error: outOfCredit }])).toBe(true);
    expect(isExpectedModelError([{ error: new Error('Internal server error') }])).toBe(false);
    expect(isExpectedModelError(['plain message'])).toBe(false);
    expect(isExpectedModelError([])).toBe(false);
  });
});
