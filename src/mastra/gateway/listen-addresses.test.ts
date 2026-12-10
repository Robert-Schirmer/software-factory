import { describe, expect, it } from 'vitest';
import { listenAddresses } from './listen-addresses';

const deps = {
  localAddresses: () => ['127.0.0.1', '192.168.1.20', '100.78.0.9', 'fd7a:115c::1'],
  resolve: async (hostname: string) => {
    const names: Record<string, string[]> = { 'laptop.tailnet.ts.net': ['100.78.0.9', 'fd7a:115c::1'], 'other.example': ['203.0.113.5'] };
    if (/^[\d.]+$/.test(hostname)) return [hostname];
    if (names[hostname]) return names[hostname];
    throw new Error('ENOTFOUND');
  },
};

describe('gateway listen addresses', () => {
  it('listens only on the configured addresses that belong to this machine', async () => {
    const result = await listenAddresses(['http://192.168.1.20:4000', 'http://laptop.tailnet.ts.net:4000'], deps);
    expect(result.addresses).toEqual(['192.168.1.20', '100.78.0.9', 'fd7a:115c::1']);
    expect(result.addresses).not.toContain('0.0.0.0');
    expect(result.skipped).toEqual([]);
  });

  it('skips addresses of other machines and names that do not resolve', async () => {
    const result = await listenAddresses(['http://192.168.1.99:4000', 'http://other.example:4000', 'http://gone.ts.net:4000', 'http://192.168.1.20:4000'], deps);
    expect(result.addresses).toEqual(['192.168.1.20']);
    expect(result.skipped).toEqual([
      'http://192.168.1.99:4000 (not an address of this machine)',
      'http://other.example:4000 (not an address of this machine)',
      "http://gone.ts.net:4000 (the name doesn't resolve)",
    ]);
  });
});
