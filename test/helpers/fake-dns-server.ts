import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import type { AddressInfo } from 'node:net';

export interface DnsQuestion {
  name: string;
  type: 'A' | 'AAAA';
}

/**
 * What the server does with a question: answer with these addresses (none of the
 * asked type is "no data", like a real server), fail, or never answer at all.
 */
export type DnsReply =
  | { a?: string[]; aaaa?: string[]; cname?: string }
  | 'servfail'
  | 'nxdomain'
  | 'refused'
  | 'silent';

/** DNS response codes (RFC 1035). */
const RCODE = { servfail: 2, nxdomain: 3, refused: 5 };
const TYPE = { A: 1, CNAME: 5, AAAA: 28 };

/**
 * A name server on a free UDP port of this machine, for what the Resolver
 * returns when the real protocol goes wrong. Point a c-ares resolver at it with
 * `setServers([server.address])`. Nothing leaves the machine.
 */
export class FakeDnsServer {
  /** Every question received, in order. A retry is a question of its own. */
  readonly questions: DnsQuestion[] = [];

  private constructor(private readonly socket: Socket) {}

  static async start(
    reply: (question: DnsQuestion) => DnsReply,
  ): Promise<FakeDnsServer> {
    const socket = createSocket('udp4');
    const server = new FakeDnsServer(socket);
    socket.on('message', (query, from) => server.answer(query, from, reply));
    await new Promise<void>((resolve) =>
      socket.bind(0, '127.0.0.1', () => resolve()),
    );
    return server;
  }

  get address(): string {
    const { port } = this.socket.address() as AddressInfo;
    return `127.0.0.1:${port}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.socket.close(() => resolve()));
  }

  private answer(
    query: Buffer,
    from: RemoteInfo,
    reply: (question: DnsQuestion) => DnsReply,
  ): void {
    // Header (12 bytes), then the name as length-prefixed labels, type, class.
    let end = 12;
    const labels: string[] = [];
    while (query[end] > 0) {
      labels.push(query.toString('latin1', end + 1, end + 1 + query[end]));
      end += query[end] + 1;
    }
    const type = query.readUInt16BE(end + 1) === TYPE.AAAA ? 'AAAA' : 'A';
    const question = { name: labels.join('.').toLowerCase(), type } as const;
    this.questions.push(question);

    const outcome = reply(question);
    if (outcome === 'silent') return;
    const records =
      typeof outcome === 'string' ? [] : recordsFor(type, outcome);

    const header = Buffer.from(query.subarray(0, 12)); // keeps the query's ID
    const rcode = typeof outcome === 'string' ? RCODE[outcome] : 0;
    header.writeUInt16BE(0x8180 | rcode, 2); // a response, recursion available
    header.writeUInt16BE(records.length, 6); // answer count
    header.writeUInt16BE(0, 8);
    header.writeUInt16BE(0, 10); // drops the query's EDNS record
    this.socket.send(
      Buffer.concat([header, query.subarray(12, end + 5), ...records]),
      from.port,
      from.address,
    );
  }
}

/** The answer section: an optional CNAME, then the addresses of the asked type. */
function recordsFor(
  type: 'A' | 'AAAA',
  { a = [], aaaa = [], cname }: Exclude<DnsReply, string>,
): Buffer[] {
  // "The name asked about" is a pointer to offset 12; a CNAME's target owns
  // the addresses that follow it.
  const asked = Buffer.from([0xc0, 12]);
  const owner = cname ? encodeName(cname) : asked;
  const addresses =
    type === 'A'
      ? a.map((ip) => Buffer.from(ip.split('.').map(Number)))
      : aaaa.map(ipv6Bytes);
  return [
    ...(cname ? [record(asked, TYPE.CNAME, owner)] : []),
    ...addresses.map((data) => record(owner, TYPE[type], data)),
  ];
}

function record(owner: Buffer, type: number, data: Buffer): Buffer {
  const fields = Buffer.alloc(10);
  fields.writeUInt16BE(type, 0);
  fields.writeUInt16BE(1, 2); // class IN
  fields.writeUInt32BE(1, 4); // TTL, seconds
  fields.writeUInt16BE(data.length, 8);
  return Buffer.concat([owner, fields, data]);
}

function encodeName(name: string): Buffer {
  const labels = name
    .split('.')
    .map((label) =>
      Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]),
    );
  return Buffer.concat([...labels, Buffer.from([0])]);
}

/** "2001:db8::10" -> 16 bytes. No zone or embedded IPv4: tests don't need them. */
function ipv6Bytes(ip: string): Buffer {
  const groups = (part: string) =>
    part ? part.split(':').map((g) => parseInt(g, 16)) : [];
  const [head, tail] = ip.split('::').map(groups);
  const all = tail
    ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
    : head;
  const bytes = Buffer.alloc(16);
  all.forEach((group, i) => bytes.writeUInt16BE(group, i * 2));
  return bytes;
}
