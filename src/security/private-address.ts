import { BlockList, isIP } from 'node:net';

/**
 * Address ranges a webhook must never be sent to: this machine, private
 * networks, link-local (incl. the 169.254.169.254 cloud metadata service, the
 * classic SSRF target), carrier-grade NAT, multicast and reserved space.
 */
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  // Azure's WireServer and platform DNS, reachable from every Azure VM like
  // the metadata service, and not in a private range:
  // https://learn.microsoft.com/azure/virtual-network/what-is-ip-address-168-63-129-16
  ['168.63.129.16', 32],
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique local (private)
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/**
 * NAT64 well-known prefix (RFC 6052). The gateway turns the last 32 bits into a
 * real IPv4 connection, so `64:ff9b::a9fe:a9fe` reaches 169.254.169.254. We
 * can't block the prefix outright: DNS64 maps public IPv4-only sites into it
 * too, so we judge the embedded IPv4 address instead.
 */
const nat64 = new BlockList();
nat64.addSubnet('64:ff9b::', 96, 'ipv6');

/**
 * NAT64 local-use prefix (RFC 8215). An operator may use any RFC 6052 prefix
 * length inside it (/48 to /96), and the IPv4 position depends on that length,
 * so it can't be read from the address. Public DNS64 never maps public sites
 * into local-use space, so the whole range is blocked.
 */
blocked.addSubnet('64:ff9b:1::', 48, 'ipv6');

/**
 * Other IPv6 forms that carry an IPv4 address. Unlike NAT64 we block these
 * outright instead of judging the embedded IPv4: nothing legitimate is hosted
 * there (all three are deprecated or obsolete, and DNS64 never maps public
 * sites into them), so a webhook URL in these ranges is either a mistake or an
 * SSRF attempt. That also keeps the code free of IPv6 bit-parsing for them.
 *
 * - ::/96 is IPv4-compatible (RFC 4291, deprecated): `::a9fe:a9fe` is
 *   169.254.169.254. It also covers `::` and `::1`.
 * - ::ffff:0:0:0/96 is IPv4-translated (RFC 2765, SIIT). Not the same as the
 *   IPv4-mapped `::ffff:0:0/96`, which is handled in isPrivateAddress.
 * - 2002::/16 is 6to4 (RFC 3056, deprecated by RFC 7526): bits 16-47 are the
 *   IPv4 address.
 * - 2001::/32 is Teredo (RFC 4380, effectively retired): bits 32-63 are the
 *   Teredo server's IPv4 address and the low 32 bits are the client's IPv4
 *   (bit-inverted). The prefix is exactly 2001:0000::/32, so the rest of 2001::
 *   (2001:4860:: Google, 2001:db8:: documentation, ...) stays allowed.
 *
 * Also blocked, though it embeds no IPv4: fec0::/10 is site-local (RFC 3879,
 * deprecated), the old IPv6 equivalent of 10/8 and 192.168/16. Nothing
 * legitimate is addressed there, but an internal network could still route it.
 * Note fe80::/10 (link-local, above) ends at febf::, so fec0::/10 is the next
 * block up, up to feff:: (multicast starts at ff00::).
 */
blocked.addSubnet('::', 96, 'ipv6');
blocked.addSubnet('::ffff:0:0:0', 96, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
blocked.addSubnet('2001::', 32, 'ipv6');
blocked.addSubnet('fec0::', 10, 'ipv6');

/** The last 32 bits of an IPv6 literal, as a dotted IPv4 address. */
function embeddedIPv4(ip: string): string {
  let text = ip.split('%')[0]; // drop a zone id (fe80::1%eth0)
  // Dotted tail (64:ff9b::10.0.0.1): rewrite as the two hex groups it stands for.
  text = text.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => {
    const hex = (hi: string, lo: string) =>
      ((Number(hi) << 8) | Number(lo)).toString(16);
    return `${hex(a, b)}:${hex(c, d)}`;
  });
  const [head, tail] = text.split('::');
  const before = head ? head.split(':') : [];
  const after = tail ? tail.split(':') : [];
  // `::` stands for however many zero groups are missing from the 8.
  const missing = tail === undefined ? 0 : 8 - before.length - after.length;
  const groups = [...before, ...Array<string>(missing).fill('0'), ...after].map(
    (g) => parseInt(g, 16),
  );
  const [high, low] = [groups[6], groups[7]];
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** True if `ip` is a literal address we must not deliver to. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return blocked.check(ip, 'ipv4');
  if (version === 6) {
    // An IPv4 address written as IPv6 (::ffff:10.0.0.1) is the same host.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    // NAT64 well-known prefix: judge the IPv4 host behind the gateway.
    if (nat64.check(ip, 'ipv6')) return blocked.check(embeddedIPv4(ip), 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return false;
}
