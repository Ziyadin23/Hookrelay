import { isPrivateAddress } from './private-address.js';

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '168.63.129.16', // Azure WireServer / platform DNS
    '::ffff:168.63.129.16', // the same host, IPv4-mapped
    '::ffff:a83f:8110', // ... in the hex form the URL parser writes
    '64:ff9b::a83f:8110', // ... through NAT64
    '64:ff9b::168.63.129.16',
    '2002:a83f:8110::1', // ... through 6to4
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    // NAT64: the embedded IPv4 is what actually gets reached
    '64:ff9b::a9fe:a9fe', // 169.254.169.254
    '64:ff9b::a00:1', // 10.0.0.1
    '64:ff9b::10.0.0.1', // dotted form
    '64:ff9b::7f00:1', // 127.0.0.1
    '64:ff9b::c0a8:101', // 192.168.1.1
    '64:FF9B:0:0:0:0:A00:1', // uppercase, fully expanded
    // NAT64 local-use prefix (RFC 8215): blocked whole, whatever the low bits
    '64:ff9b:1::a9fe:a9fe',
    '64:ff9b:1::10.0.0.1',
    '64:ff9b:1:abcd::a00:1',
    '64:ff9b:1::808:808', // even an embedded public IPv4: its position is unknown
    '64:ff9b:1:ffff:ffff:ffff:ffff:ffff', // last address of the /48 range
    // IPv4-compatible ::/96 (deprecated): the low 32 bits are an IPv4 address
    '::a9fe:a9fe', // 169.254.169.254
    '::7f00:1', // 127.0.0.1
    '::10.0.0.1', // dotted form
    '::808:808', // even a public one: nothing legitimate lives in ::/96
    // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
    '::ffff:0:7f00:1', // 127.0.0.1
    '::ffff:0:a9fe:a9fe', // 169.254.169.254
    '0:0:0:0:ffff:0:a00:1', // fully expanded, 10.0.0.1
    '::ffff:0:808:808', // even a public one
    // 6to4 2002::/16: bits 16-47 are an IPv4 address
    '2002:a9fe:a9fe::1', // 169.254.169.254
    '2002:7f00:1::1', // 127.0.0.1
    '2002:0a00:0001:abcd::1', // 10.0.0.1, with a subnet id
    '2002:808:808::1', // even a public one
    // Teredo 2001::/32 (exactly 2001:0000::/32): embeds server and client IPv4
    '2001::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2', // RFC 4380 example
    '2001:0:a9fe:a9fe::1', // Teredo server field = 169.254.169.254
    '2001:0:ffff:ffff:ffff:ffff:ffff:ffff', // top of the range
    '2001:0000::1', // same address, written out
    // site-local fec0::/10 (RFC 3879, deprecated): fec0 through feff
    'fec0::1',
    'fec0::a00:1',
    'fed0::1',
    'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', // top of the range
  ])('blocks %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '93.184.215.14',
    '172.15.255.255', // just below 172.16/12
    '172.32.0.0', // just above
    '168.63.129.15', // the neighbours of the one Azure address
    '168.63.129.17',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    // DNS64 maps public IPv4-only sites into the NAT64 prefix: must stay allowed
    '64:ff9b::808:808', // 8.8.8.8
    '64:ff9b::8.8.8.8',
    '64:ff9a::a00:1', // not NAT64: just below 64:ff9b::/32
    '::ffff:808:808', // IPv4-mapped in hex form (8.8.8.8) is not the translated range
    '::1:0:0:0:1', // just outside ::/96
    '2001:4860:4860::8888', // Google DNS: other 2001: space is public
    '2001:1::1', // just above Teredo 2001:0000::/32
    '2001:db8::1', // documentation (RFC 3849): unroutable, not an SSRF target
    '2001:200::1', // APNIC allocation
    '2000::1', // just below 2001::/32
    '2003::1', // just above 2002::/16
    'fe7f::1', // just below link-local fe80::/10
  ])('allows public address %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });

  it('returns false for things that are not IP addresses (hostnames are resolved first)', () => {
    expect(isPrivateAddress('example.com')).toBe(false);
  });
});
