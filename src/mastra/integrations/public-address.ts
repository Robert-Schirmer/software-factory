import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';

/**
 * Decides which web addresses the factory may connect to on someone's behalf
 * (see guarded-proxy.ts). The factory runs on a machine inside a private
 * network, so a link someone pastes in the chat must never reach this machine,
 * the local network or cloud metadata endpoints:
 *
 * - http(s) on the default ports only, no credentials in the URL
 * - no local host names (localhost, *.local, *.internal, names without a dot)
 * - every address a host name resolves to is checked when the connection is
 *   made, so DNS tricks can't swap in a private address after a check
 */

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/**
 * True for anything that isn't a public IP address. (Node's BlockList checks
 * IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 against the IPv4 ranges, so
 * they need no separate rule; an IPv6 rule for ::ffff:0:0/96 would match every
 * IPv4 address.)
 */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return blocked.check(address, 'ipv4');
  if (version === 6) return blocked.check(address, 'ipv6');
  return true;
}

export class BlockedAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedAddressError';
  }
}

const LOCAL_NAME = /(^|\.)(localhost|local|internal|lan|home|intranet|corp|home\.arpa)$/i;

/** The URL, if it may be fetched; throws a readable error otherwise. */
export function checkPublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BlockedAddressError(`"${raw}" isn't a valid web address.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BlockedAddressError('Only http and https links can be opened.');
  if (url.username || url.password) throw new BlockedAddressError("Links with a user name or password can't be opened.");
  if (url.port && url.port !== '80' && url.port !== '443') throw new BlockedAddressError('Only websites on the standard ports can be opened.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedAddressError('Local and private network addresses can\'t be opened.');
  } else if (!host.includes('.') || LOCAL_NAME.test(host.replace(/\.$/, ''))) {
    throw new BlockedAddressError('Local and private network addresses can\'t be opened.');
  }
  return url;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;
type Resolver = (hostname: string, options: dns.LookupAllOptions, callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

/** A DNS lookup for http(s).request that refuses host names resolving to any non-public address. */
export function guardedLookup(resolve: Resolver = dns.lookup as unknown as Resolver) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '');
      if (!addresses.length || addresses.some(entry => isBlockedAddress(entry.address))) {
        const refused: NodeJS.ErrnoException = new BlockedAddressError(`${hostname} points to a local or private network address, so it can't be opened.`);
        refused.code = 'EBLOCKED';
        return callback(refused, '');
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}
