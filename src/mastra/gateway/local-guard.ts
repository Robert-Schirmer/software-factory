/**
 * Stops other web pages from using the factory's servers through the browser of
 * someone on this machine or network:
 *
 * - Host check (DNS rebinding): a page on evil.example can make its own name
 *   resolve to 127.0.0.1 and then read from the server as if same-origin. The
 *   browser still sends `Host: evil.example`, so only the names the server is
 *   really reached by are accepted.
 * - Origin check (Mastra only): browsers send Origin on cross-site writes and
 *   fetches. Restricting CORS alone wouldn't stop a cross-site POST from
 *   running, only from being read, so such requests are refused outright.
 *   Requests without Origin (the gateway's server-side calls, curl, page
 *   navigations) are unaffected.
 */

type GuardContext = { req: { url: string; header(name: string): string | undefined } };
type Next = () => Promise<void>;

export type LocalGuardOptions = {
  /** Accepted Host header values, e.g. "localhost:4111". */
  allowedHosts: string[];
  /** If set, requests carrying an Origin header must use one of these. */
  allowedOrigins?: string[];
};

export function hostsFor(origins: string[]): string[] {
  return origins.map(origin => new URL(origin).host.toLowerCase());
}

/** The names the localhost-only Mastra server answers to. */
export function localOrigins(port: number): string[] {
  return [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`];
}

export function localGuard(options: LocalGuardOptions) {
  const hosts = new Set(options.allowedHosts.map(host => host.toLowerCase()));
  const origins = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
  return async (c: GuardContext, next: Next): Promise<Response | void> => {
    const host = (c.req.header('host') ?? new URL(c.req.url).host).toLowerCase();
    if (!hosts.has(host)) {
      return new Response('Unknown host', { status: 421, headers: { 'content-type': 'text/plain' } });
    }
    const origin = c.req.header('origin');
    if (origins && origin !== undefined && !origins.has(origin)) {
      return new Response('Cross-site request refused', { status: 403, headers: { 'content-type': 'text/plain' } });
    }
    await next();
  };
}
