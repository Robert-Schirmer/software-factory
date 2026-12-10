import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPublicUrl, guardedLookup, isBlockedAddress } from './public-address';
import { type GuardedProxy, startGuardedProxy } from './guarded-proxy';

describe('isBlockedAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.118', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.1.1', 'not-an-ip'])(
    'blocks %s',
    address => expect(isBlockedAddress(address)).toBe(true),
  );
  it.each(['8.8.8.8', '104.18.28.16', '2606:4700::6812:1c10', '::ffff:8.8.8.8'])('allows %s', address => expect(isBlockedAddress(address)).toBe(false));
});

describe('checkPublicUrl', () => {
  it.each([
    'file:///etc/passwd',
    'ftp://example.com/',
    'http://localhost:4000/',
    'http://app.localhost/',
    'http://printer.local/',
    'http://intranet/',
    'http://192.168.1.118/',
    'http://[::1]/',
    'http://169.254.169.254/latest/meta-data/',
    'https://example.com:8443/',
    'https://user:secret@example.com/',
    'not a url',
  ])('refuses %s', url => expect(() => checkPublicUrl(url)).toThrow());
  it.each(['https://example.com/', 'http://example.com:80/page', 'https://www.example.co.uk:443/x?y=1'])('allows %s', url =>
    expect(checkPublicUrl(url).hostname).toContain('example'),
  );
});

describe('guardedLookup', () => {
  const resolverFor = (addresses: string[]) => (_host: string, _options: unknown, callback: (error: null, list: { address: string; family: number }[]) => void) =>
    callback(null, addresses.map(address => ({ address, family: net.isIP(address) })));
  const lookup = (addresses: string[], options: { all?: boolean } = {}) =>
    new Promise<{ error: NodeJS.ErrnoException | null; address: unknown }>(resolve =>
      guardedLookup(resolverFor(addresses) as never)('site.example', options, (error, address) => resolve({ error, address })),
    );

  it('refuses a name if any of its addresses is private (DNS rebinding)', async () => {
    expect((await lookup(['93.184.216.34', '127.0.0.1'])).error?.code).toBe('EBLOCKED');
    expect((await lookup(['10.0.0.5'])).error?.code).toBe('EBLOCKED');
  });

  it('passes public addresses through, one or all', async () => {
    expect(await lookup(['93.184.216.34'])).toEqual({ error: null, address: '93.184.216.34' });
    expect((await lookup(['93.184.216.34'], { all: true })).address).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });
});

describe('guarded proxy', () => {
  let proxy: GuardedProxy | null = null;
  afterEach(async () => {
    await proxy?.close();
    proxy = null;
  });

  const send = (port: number, request: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
      let reply = '';
      socket.on('data', chunk => {
        reply += chunk.toString();
        if (reply.includes('\r\n\r\n')) socket.destroy();
      });
      socket.on('close', () => resolve(reply));
      socket.on('error', reject);
      setTimeout(() => socket.destroy(), 5000);
    });

  it('refuses tunnels and requests to local and private addresses', async () => {
    proxy = await startGuardedProxy({ maxBytes: 1_000_000 });
    const port = Number(new URL(proxy.server).port);
    expect(await send(port, 'CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/);
    expect(await send(port, 'CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/);
    expect(await send(port, `CONNECT 192.168.1.118:${port} HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/);
    expect(await send(port, 'GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/);
    expect([...proxy.refused]).toEqual(expect.arrayContaining(['127.0.0.1', 'localhost', '169.254.169.254']));
  });
});
