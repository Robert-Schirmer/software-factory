import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { type GatewayOptions, createGatewayApp } from './app';

/**
 * Starts the gateway next to the Mastra server, in the same process, so
 * `npm run dev` and `npm run start` run both. Survives `mastra dev` reloads by
 * closing the previous instance first.
 */

type RunningGateway = { close(): void };
const globalKey = Symbol.for('software-factory.gateway');
const registry = globalThis as unknown as Record<symbol, RunningGateway | undefined>;

/** Finds the built chat app (ui/dist) by walking up from the working directory. */
export function findUiDir(env: Record<string, string | undefined> = process.env): string | null {
  if (env.FACTORY_UI_DIR?.trim()) return resolve(env.FACTORY_UI_DIR.trim());
  const starts = [env.MASTRA_PROJECT_ROOT, process.cwd()].filter((dir): dir is string => Boolean(dir));
  for (const start of starts) {
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      const candidate = join(dir, 'ui', 'dist');
      if (existsSync(join(candidate, 'index.html'))) return candidate;
      if (dirname(dir) === dir) break;
    }
  }
  return null;
}

/** Listens on each of hosts (IP addresses) at the same port. */
export function startGateway(options: GatewayOptions & { hosts: string[]; port: number }): void {
  registry[globalKey]?.close();
  const app = createGatewayApp(options);
  const servers = options.hosts.map(host => {
    const server = serve({ fetch: app.fetch, hostname: host, port: options.port });
    server.on('error', error => console.error(`[software-factory] Gateway failed to start on ${host}:${options.port}: ${error.message}`));
    return server as unknown as { closeAllConnections?: () => void; close: () => void };
  });
  registry[globalKey] = {
    close: () => {
      for (const http of servers) {
        http.closeAllConnections?.();
        http.close();
      }
    },
  };
  if (!options.uiDir) console.warn('[software-factory] The chat app (ui/dist) is not built yet; run `npm run build`.');
}
