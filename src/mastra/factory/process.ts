import { spawn } from 'node:child_process';

export type CommandResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

const MAX_OUTPUT = 200_000;

/**
 * Runs a command without a shell (no quoting or injection issues), with an
 * explicit environment. Nothing from this process's environment is passed unless
 * listed in `env`, so tokens in .env don't reach child processes by accident.
 */
export function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string>; timeoutMs?: number; input?: string },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const append = (current: string, chunk: Buffer) => (current.length < MAX_OUTPUT ? current + chunk.toString() : current);
    child.stdout.on('data', chunk => (stdout = append(stdout, chunk)));
    child.stderr.on('data', chunk => (stderr = append(stderr, chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs ?? 120_000);
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
    child.stdin.end(options.input ?? '');
  });
}

/** Last part of a command's output, for error messages and agent feedback. */
export function tail(text: string, maxChars = 6000): string {
  return text.length > maxChars ? `…${text.slice(-maxChars)}` : text;
}
