/**
 * Ports that fetch refuses to connect to: the "bad port" list of the Fetch
 * standard (https://fetch.spec.whatwg.org/#port-blocking), which browsers and
 * undici follow, kept here because undici does not export its own copy.
 * url-syntax.spec.ts checks, against the real fetch, that this is the list.
 */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

/**
 * Why fetch could never send to this URL, or null if it can. Two things the
 * validator used for the API's input (validator.js) lets through but the parser
 * that sends (WHATWG URL, inside undici) does not: a URL it cannot parse (an
 * IPv6 zone id, `foo.0x1`, a zero width joiner in the host), and a port it
 * refuses. Retrying never helps either, so this is asked when a URL is saved
 * and again before each send.
 */
export function unsendableUrlReason(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'The URL cannot be parsed';
  }
  // `port` is '' for the scheme's default port (80, 443), which is never bad.
  if (parsed.port !== '' && FETCH_BAD_PORTS.has(Number(parsed.port))) {
    return `Port ${parsed.port} is not allowed: HTTP clients refuse to connect to it`;
  }
  return null;
}
