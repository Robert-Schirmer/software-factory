import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { changedPaths, commitAll, git } from './git';
import { ImageSizeGuard, imageDimensions, oversizeReason } from './image-guard';
import { estimateStepCost } from './models';
import { BuildBudgetError, BuildStoppedError, maxBuildCost, runBuilder } from './pipeline';
import { describeToolCall, describeToolCallStart } from './progress';

const root = mkdtempSync(join(tmpdir(), 'cost-images-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function jpeg(width: number, height: number): Uint8Array {
  // SOI, an APP0 segment to skip, then a baseline frame header.
  const app0 = [0xff, 0xe0, 0, 16, ...new Array(14).fill(0)];
  const sof = [0xff, 0xc0, 0, 17, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, ...new Array(9).fill(0)];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
}

describe('image size guard', () => {
  it('reads PNG and JPEG dimensions', () => {
    expect(imageDimensions(png(4096, 2918))).toEqual({ width: 4096, height: 2918 });
    expect(imageDimensions(jpeg(1440, 960))).toEqual({ width: 1440, height: 960 });
    expect(imageDimensions(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('flags images over 2000px a side, and leaves PDFs and small images alone', () => {
    expect(oversizeReason(png(4096, 2918), 'image/png')).toMatch(/4096×2918px/);
    expect(oversizeReason(jpeg(1440, 960), 'image/jpeg')).toBeNull();
    expect(oversizeReason(new Uint8Array(10), 'application/pdf')).toBeNull();
  });

  it('replaces an oversized image the agent opened with a note', async () => {
    const updates: unknown[] = [];
    const messageList = { updateToolInvocation: (part: unknown) => updates.push(part) };
    const media = (bytes: Uint8Array) => ({
      __workspaceMedia: true,
      text: 'src/assets/images/beach.png (12000000 bytes, image/png)',
      mediaType: 'image/png',
      data: Buffer.from(bytes).toString('base64'),
    });
    const guard = new ImageSizeGuard();
    const call = (result: unknown) =>
      guard.processToolResult({ toolName: 'mastra_workspace_read_file', toolCallId: 'c1', args: { path: 'x' }, result, messageList } as never);

    await call(media(png(1200, 800)));
    await call('plain text file');
    expect(updates).toHaveLength(0);

    await call(media(png(4096, 2918)));
    expect(updates).toHaveLength(1);
    const { toolInvocation } = updates[0] as { toolInvocation: { result: string; toolCallId: string } };
    expect(toolInvocation.toolCallId).toBe('c1');
    expect(toolInvocation.result).toMatch(/^src\/assets\/images\/beach\.png .*not shown, because it's 4096×2918px/);
  });
});

/** A builder that spends $0.40 a step (200k uncached input on Sonnet) for up to `steps` steps, writing a file in each. */
function fakeMastra(steps: number) {
  const calls = { steps: 0 };
  type Options = {
    abortSignal: AbortSignal;
    onChunk: (chunk: { type: string; payload: object }) => Promise<void>;
    onStepFinish: (step: { usage: object }) => void;
  };
  const run = async (options: Options) => {
    for (let i = 0; i < steps; i++) {
      if (options.abortSignal.aborted) return '';
      calls.steps++;
      await options.onChunk({ type: 'tool-call-input-streaming-start', payload: { toolName: 'mastra_workspace_write_file' } });
      await options.onChunk({ type: 'tool-call', payload: { toolName: 'mastra_workspace_write_file', args: { path: `src/pages/page-${i}.astro` } } });
      options.onStepFinish({ usage: { inputTokens: 200_000, outputTokens: 0 } });
    }
    return ' done ';
  };
  const mastra = {
    getAgent: () => ({ stream: async (_message: unknown, options: Options) => ({ text: run(options) }) }),
  } as unknown as Mastra;
  return { mastra, calls };
}

describe('builder spending', () => {
  afterEach(() => {
    delete process.env.FACTORY_MAX_BUILD_COST;
  });

  it('prices cache reads at a tenth and cache writes at 1.25 times the input price', () => {
    const sonnet = 'anthropic/claude-sonnet-5-5';
    // 200k input, all cached: $0.02, against $0.40 uncached.
    expect(estimateStepCost(sonnet, { inputTokens: 200_000, cachedInputTokens: 200_000, outputTokens: 0 })).toBeCloseTo(0.02, 5);
    expect(estimateStepCost(sonnet, { inputTokens: 200_000, outputTokens: 0 })).toBeCloseTo(0.4, 5);
    // Uncached input reported separately from the cached part.
    expect(estimateStepCost(sonnet, { inputTokens: 1_000, cachedInputTokens: 100_000, cacheCreationInputTokens: 0, outputTokens: 2_000 })).toBeCloseTo(0.002 + 0.01 + 0.02, 5);
    expect(estimateStepCost(sonnet, { inputTokens: 10_000, cacheCreationInputTokens: 10_000 })).toBeCloseTo(0.025, 5);
    // Unknown models are priced as the most expensive one.
    expect(estimateStepCost('anthropic/unknown', { outputTokens: 1_000_000 })).toBe(40);
  });

  it('reads the limit from FACTORY_MAX_BUILD_COST, defaulting to $15', () => {
    expect(maxBuildCost()).toBe(15);
    process.env.FACTORY_MAX_BUILD_COST = '2.5';
    expect(maxBuildCost()).toBe(2.5);
    process.env.FACTORY_MAX_BUILD_COST = 'lots';
    expect(maxBuildCost()).toBe(15);
  });

  it('stops the builder once the run reaches the limit, counting every round of the run', async () => {
    process.env.FACTORY_MAX_BUILD_COST = '1';
    const parent = new RequestContext();
    const { mastra, calls } = fakeMastra(2);
    expect(await runBuilder(mastra, root, 'build', { requestContext: parent })).toBe('done'); // $0.80

    const second = runBuilder(mastra, root, 'fix', { requestContext: parent });
    await expect(second).rejects.toBeInstanceOf(BuildBudgetError);
    await expect(second).rejects.toThrow(/about \$1\.20 of its \$1\.00 limit/);
    expect(calls.steps).toBe(3);

    // Over the limit already: the next round doesn't start.
    await expect(runBuilder(mastra, root, 'look', { requestContext: parent })).rejects.toBeInstanceOf(BuildBudgetError);
    expect(calls.steps).toBe(3);
  });
});

describe('builder progress', () => {
  it('describes builder actions in plain words', () => {
    expect(describeToolCall('mastra_workspace_write_file', { path: 'src/pages/about.astro' })).toBe('Writing src/pages/about.astro');
    expect(describeToolCall('mastra_workspace_edit_file', { path: './src/layouts/BaseLayout.astro' })).toBe('Editing src/layouts/BaseLayout.astro');
    expect(describeToolCall('mastra_workspace_read_file', { path: 'src/assets/images/beach.png' })).toBe('Looking at src/assets/images/beach.png');
    expect(describeToolCall('mastra_workspace_execute_command', { command: 'npm run build' })).toBe('Building the site to test it');
    expect(describeToolCall('mastra_workspace_execute_command', { command: 'npm run check' })).toBe('Running the type check');
    expect(describeToolCall('mastra_workspace_execute_command', { command: 'ls -la src' })).toBe('Running `ls -la src`');
    expect(describeToolCall('mastra_workspace_file_stat', { path: 'x' })).toBeNull();
    expect(describeToolCallStart('mastra_workspace_write_file')).toBe('Writing a file');
    expect(describeToolCallStart('mastra_workspace_read_file')).toBeNull();
  });

  it('reports what the builder does to the step writer, counting its actions', async () => {
    const events: unknown[] = [];
    const { mastra } = fakeMastra(2);
    await runBuilder(mastra, root, 'build', { requestContext: new RequestContext(), progress: { write: event => void events.push(event) } });
    expect(events).toEqual([
      { type: 'factory-progress', activity: 'Writing a file', actions: 0 },
      { type: 'factory-progress', activity: 'Writing src/pages/page-0.astro', actions: 1 },
      { type: 'factory-progress', activity: 'Writing a file', actions: 1 },
      { type: 'factory-progress', activity: 'Writing src/pages/page-1.astro', actions: 2 },
    ]);
  });

  it('stops the builder when the run is stopped from the chat', async () => {
    const stop = new AbortController();
    const { mastra, calls } = fakeMastra(5);
    const progress = { write: () => void (calls.steps === 2 && stop.abort()) };
    await expect(runBuilder(mastra, root, 'build', { requestContext: new RequestContext(), progress, signal: stop.signal })).rejects.toBeInstanceOf(BuildStoppedError);
    expect(calls.steps).toBe(2);
    // Already stopped: the builder doesn't start.
    await expect(runBuilder(mastra, root, 'build', { requestContext: new RequestContext(), signal: stop.signal })).rejects.toBeInstanceOf(BuildStoppedError);
    expect(calls.steps).toBe(2);
  });

  it('never fails the build when the chat has gone away', async () => {
    const { mastra } = fakeMastra(1);
    const progress = { write: () => Promise.reject(new Error('stream closed')) };
    expect(await runBuilder(mastra, root, 'build', { requestContext: new RequestContext(), progress })).toBe('done');
  });
});

describe('scratch folder', () => {
  it('is never listed as a change or committed', async () => {
    const dir = join(root, 'repo');
    mkdirSync(join(dir, '.tmp'), { recursive: true });
    await git(dir, ['init', '--quiet', '--initial-branch=main']);
    await git(dir, ['config', 'user.name', 'Factory']);
    await git(dir, ['config', 'user.email', 'factory@example.com']);
    writeFileSync(join(dir, '.tmp', 'beach-small.png'), 'x');
    expect(await changedPaths(dir)).toEqual([]);

    writeFileSync(join(dir, 'page.astro'), '<h1>Hi</h1>');
    await commitAll(dir, 'Add page');
    expect((await git(dir, ['ls-files'])).trim()).toBe('page.astro');
  });
});
