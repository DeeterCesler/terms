import { isIPv6 } from 'net';

/**
 * What a rate limit counts by. One home or server usually controls a whole IPv6
 * /64 and can use a new address for every request, so IPv6 visitors are counted
 * by that block. IPv4 addresses are counted one by one.
 */
export function visitorKey(address: string | undefined): string {
  const ip = (address ?? '').split('%')[0]!;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!isIPv6(ip)) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right];
  return `${groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
