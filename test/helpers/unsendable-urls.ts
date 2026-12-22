/**
 * URLs that validator.js's `@IsUrl` accepts but the parser that sends (WHATWG
 * URL, which undici's fetch uses) does not, or that fetch refuses to connect
 * to. Each is [url, what the 400 must say].
 */
export const UNSENDABLE_URLS: [string, RegExp][] = [
  ['http://[fe80::1%25eth0]/', /cannot be parsed/],
  ['http://foo.0x1/', /cannot be parsed/],
  ['http://a\u200d.example/hook', /cannot be parsed/], // zero width joiner
  ['http://a\u200e.example/hook', /cannot be parsed/], // left-to-right mark
  ['https://example.com:25/hook', /Port 25 is not allowed/],
  ['https://example.com:587/hook', /Port 587 is not allowed/],
  ['http://example.com:2049/hook', /Port 2049 is not allowed/],
  ['http://example.com:5060/hook', /Port 5060 is not allowed/],
  ['http://example.com:6000/hook', /Port 6000 is not allowed/],
];
