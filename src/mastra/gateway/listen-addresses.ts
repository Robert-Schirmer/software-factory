import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';

/**
 * The local IP addresses the gateway listens on: those of the configured
 * public addresses (FACTORY_PUBLIC_URL), e.g. the LAN IP and the Tailscale
 * name. Never 0.0.0.0, so the factory isn't reachable on other networks this
 * machine joins (a café's Wi-Fi, a VPN). Names are resolved once at startup.
 */

export type ListenDeps = {
  resolve?: (hostname: string) => Promise<string[]>;
  localAddresses?: () => string[];
};

const defaultResolve = async (hostname: string) => (await lookup(hostname, { all: true })).map(entry => entry.address);
const defaultLocalAddresses = () =>
  Object.values(networkInterfaces())
    .flat()
    .filter(entry => entry !== undefined)
    .map(entry => entry.address);

export async function listenAddresses(publicUrls: string[], deps: ListenDeps = {}): Promise<{ addresses: string[]; skipped: string[] }> {
  const resolve = deps.resolve ?? defaultResolve;
  const local = new Set((deps.localAddresses ?? defaultLocalAddresses)().map(address => address.toLowerCase()));
  const addresses = new Set<string>();
  const skipped: string[] = [];
  for (const url of publicUrls) {
    const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
    let resolved: string[];
    try {
      resolved = await resolve(hostname);
    } catch {
      skipped.push(`${url} (the name doesn't resolve)`);
      continue;
    }
    const mine = resolved.filter(address => local.has(address.toLowerCase()));
    if (!mine.length) skipped.push(`${url} (not an address of this machine)`);
    for (const address of mine) addresses.add(address);
  }
  return { addresses: [...addresses], skipped };
}
