import { connect, createServer, Server, Socket } from 'node:net';

/**
 * A TCP proxy in front of a real Redis that a test can cut, to get a client
 * that was connected and then lost its connection (what an outage looks like).
 * A client that never connected behaves differently: BullMQ holds its
 * commands back until the first connection is ready.
 */
export class CuttableProxy {
  private constructor(
    private readonly server: Server,
    private readonly sockets: Set<Socket>,
    readonly url: string,
  ) {}

  /** Listens on a free local port and forwards to `target` (a redis:// URL). */
  static async start(target: string): Promise<CuttableProxy> {
    const { hostname, port, pathname } = new URL(target);
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      const upstream = connect(Number(port || 6379), hostname);
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
      }
      client.pipe(upstream).pipe(client);
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('proxy is not listening');
    }
    // Keep the database number from the target URL (e.g. /4).
    const url = `redis://127.0.0.1:${address.port}${pathname}`;
    return new CuttableProxy(server, sockets, url);
  }

  /** Drops every open connection and refuses new ones, like Redis going down. */
  async cut(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
