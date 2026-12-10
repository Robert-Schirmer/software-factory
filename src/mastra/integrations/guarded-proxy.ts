import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { checkPublicUrl, guardedLookup } from './public-address';

/**
 * A short-lived HTTP proxy on 127.0.0.1 that the reference-site browser sends
 * all its traffic through. It only connects to public addresses: host names
 * are resolved here and every address is checked (see public-address.ts), so a
 * page's own scripts can't reach this machine, the office network or cloud
 * metadata endpoints. It also caps the total bytes transferred.
 */

export type GuardedProxy = {
  server: string;
  /** Hosts that were refused, for the report. */
  refused: Set<string>;
  /** True once the byte limit cut traffic off. */
  limitReached: () => boolean;
  close: () => Promise<void>;
};

const HOP_HEADERS = ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade'];

export async function startGuardedProxy(options: { maxBytes: number }): Promise<GuardedProxy> {
  const refused = new Set<string>();
  const sockets = new Set<Duplex>();
  let transferred = 0;
  let limited = false;
  const lookup = guardedLookup();

  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk: Buffer) => {
      transferred += chunk.length;
      if (transferred > options.maxBytes && !limited) {
        limited = true;
        for (const open of sockets) open.destroy();
      }
    });
    socket.on('error', () => socket.destroy());
  };

  const server = http.createServer((request, response) => {
    let target: URL;
    try {
      target = checkPublicUrl(request.url ?? '');
    } catch {
      refused.add(safeHost(request.url));
      response.writeHead(403).end();
      return;
    }
    if (limited || target.protocol !== 'http:') {
      response.writeHead(limited ? 503 : 400).end();
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...request.headers, host: target.host };
    for (const name of HOP_HEADERS) delete headers[name];
    const upstream = http.request(target, { method: request.method, headers, lookup: lookup as never, agent: false, timeout: 20_000 }, reply => {
      track(reply.socket);
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'EBLOCKED') refused.add(target.hostname);
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    upstream.on('timeout', () => upstream.destroy());
    request.pipe(upstream);
  });

  server.on('connect', (request: http.IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    const authority = request.url ?? '';
    let target: URL;
    try {
      target = checkPublicUrl(`https://${authority}`);
    } catch {
      refused.add(safeHost(`https://${authority}`));
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (limited) {
      client.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port || 443);
    lookup(host, {}, (error, address) => {
      if (error || typeof address !== 'string') {
        if ((error as NodeJS.ErrnoException | null)?.code === 'EBLOCKED') refused.add(host);
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const upstream = net.connect({ host: address, port, timeout: 20_000 }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      track(upstream);
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      client.on('close', () => upstream.destroy());
    });
  });
  server.on('connection', socket => sockets.add(socket));
  server.on('clientError', (_error, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;
  return {
    server: `http://127.0.0.1:${port}`,
    refused,
    limitReached: () => limited,
    close: () =>
      new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function safeHost(raw: string | undefined): string {
  try {
    return new URL(raw ?? '').hostname || '(invalid)';
  } catch {
    return '(invalid)';
  }
}
