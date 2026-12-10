import { WORKSPACE_TOOLS } from '@mastra/core/workspace';

/**
 * Live progress from inside workflow steps, so a long build doesn't look stuck
 * in the chat. Steps write these events to their stream `writer`; the Site
 * Manager passes workflow events through to the chat UI as tool output, where
 * the running step shows the latest activity.
 */

export const PROGRESS_EVENT = 'factory-progress';

/** What's happening right now, in plain words, and how many builder actions this step has taken. */
export type ProgressEvent = { type: typeof PROGRESS_EVENT; activity: string; actions?: number };

/** A workflow step's stream writer (or anything with the same write method). */
export type ProgressWriter = { write(data: unknown): Promise<void> | void };

/** Sends a progress event. Never fails the step: progress is only informational. */
export async function reportProgress(writer: ProgressWriter | undefined, activity: string, actions?: number): Promise<void> {
  if (!writer) return;
  try {
    const event: ProgressEvent = { type: PROGRESS_EVENT, activity, ...(actions === undefined ? {} : { actions }) };
    await writer.write(event);
  } catch {
    // The chat may have gone away; the build carries on.
  }
}

const FS = WORKSPACE_TOOLS.FILESYSTEM;
const SANDBOX = WORKSPACE_TOOLS.SANDBOX;
const IMAGE = /\.(png|jpe?g|webp|gif|avif|svg)$/i;

function shortPath(path: unknown): string {
  const text = typeof path === 'string' ? path.replace(/^\.?\//, '') : '';
  return text.length > 60 ? `…${text.slice(-59)}` : text || 'a file';
}

function describeCommand(command: string): string {
  if (/\bnpm (run )?build\b|astro build/.test(command)) return 'Building the site to test it';
  if (/\bnpm run check\b|astro check|\btsc\b/.test(command)) return 'Running the type check';
  if (/\bnpm (install|i|ci)\b/.test(command)) return 'Installing packages';
  if (/\bcdk\b/.test(command)) return 'Checking the infrastructure';
  const short = command.trim().replace(/\s+/g, ' ');
  return `Running \`${short.length > 50 ? `${short.slice(0, 49)}…` : short}\``;
}

/** A plain description of a builder tool call, or null for calls not worth showing. */
export function describeToolCall(toolName: string, args: Record<string, unknown> = {}): string | null {
  switch (toolName) {
    case FS.READ_FILE:
      return IMAGE.test(String(args.path ?? '')) ? `Looking at ${shortPath(args.path)}` : `Reading ${shortPath(args.path)}`;
    case FS.WRITE_FILE:
      return `Writing ${shortPath(args.path)}`;
    case FS.EDIT_FILE:
    case FS.AST_EDIT:
      return `Editing ${shortPath(args.path)}`;
    case FS.APPLY_PATCH:
      return 'Editing files';
    case FS.DELETE:
      return `Deleting ${shortPath(args.path)}`;
    case FS.LIST_FILES:
      return 'Looking through the files';
    case FS.GREP:
      return 'Searching the code';
    case SANDBOX.EXECUTE_COMMAND:
      return describeCommand(String(args.command ?? ''));
    case SANDBOX.GET_PROCESS_OUTPUT:
      return 'Waiting for a command to finish';
    default:
      return null;
  }
}

/** Shown while the model writes a tool call's input, which for a large file can take a minute or more. */
export function describeToolCallStart(toolName: string): string | null {
  if (toolName === FS.WRITE_FILE) return 'Writing a file';
  if (toolName === FS.EDIT_FILE || toolName === FS.APPLY_PATCH || toolName === FS.AST_EDIT) return 'Writing an edit';
  return null;
}
