import { createServer, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A receiver that accepts a request and leaves it unanswered until the test
 * calls `release()`: what a customer's hung server looks like. It counts the
 * requests that are open at the same moment, which is what a concurrency limit
 * bounds.
 *
 * A request ends when the receiver answers it or when its sender gives up (the
 * delivery timeout), whichever comes first.
 */
export class HangingReceiver {
  /** The path of every request received, oldest first. */
  readonly paths: string[] = [];
  private readonly open = new Set<ServerResponse>();
  private released = false;
  private peak = 0;

  private constructor(private readonly server: Server) {}

  /** Port 0 = any free port. */
  static async start(): Promise<HangingReceiver> {
    const server = createServer();
    const receiver = new HangingReceiver(server);
    server.on('request', (req, res) => {
      req.resume(); // the body is of no interest, but it must not stall the socket
      receiver.paths.push(req.url ?? '/');
      if (receiver.released) {
        res.writeHead(200).end('ok');
        return;
      }
      receiver.open.add(res);
      receiver.peak = Math.max(receiver.peak, receiver.open.size);
      res.on('close', () => receiver.open.delete(res));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return receiver;
  }

  /** Base URL; append any path. */
  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  /** Requests open right now: received, and neither answered nor given up on. */
  get inFlight(): number {
    return this.open.size;
  }

  /** The most requests that were open at the same moment since the last reset. */
  get maxInFlight(): number {
    return this.peak;
  }

  /** Answers every open request with 200, and every later one at once. */
  release(): void {
    this.released = true;
    // Deleting the element just visited is safe while iterating a Set.
    for (const res of this.open) {
      this.open.delete(res);
      res.writeHead(200).end('ok');
    }
  }

  /** Back to hanging, with the counters cleared. Open requests are answered first. */
  reset(): void {
    this.release();
    this.released = false;
    this.paths.length = 0;
    this.peak = 0;
  }

  async close(): Promise<void> {
    this.release();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
