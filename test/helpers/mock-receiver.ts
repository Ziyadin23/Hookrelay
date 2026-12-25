import {
  createServer,
  IncomingHttpHeaders,
  IncomingMessage,
  Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReceivedRequest {
  path: string;
  headers: IncomingHttpHeaders;
  /** Exactly the bytes received: what signature verification needs. */
  rawBody: string;
  receivedAt: Date;
}

export interface MockResponse {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  /** Wait this long before answering (to simulate a slow receiver). */
  delayMs?: number;
  /** Answer only once this has resolved: the test decides when. */
  after?: Promise<unknown>;
}

type Responder = (request: ReceivedRequest) => MockResponse;

/** A local HTTP server that plays the customer's webhook endpoint in tests. */
export class MockReceiver {
  readonly requests: ReceivedRequest[] = [];
  private responder: Responder = () => ({ status: 200, body: 'ok' });

  private constructor(private readonly server: Server) {}

  /** Port 0 = any free port. */
  static async start(port = 0): Promise<MockReceiver> {
    const server = createServer();
    const receiver = new MockReceiver(server);
    server.on('request', (req, res) => {
      void receiver.handle(req).then(({ status, body, headers }) => {
        res.writeHead(status, headers).end(body);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(port, '127.0.0.1', resolve),
    );
    return receiver;
  }

  /** Base URL; append any path, e.g. `${receiver.url}/orders`. */
  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  respondWith(response: MockResponse | Responder): void {
    this.responder = typeof response === 'function' ? response : () => response;
  }

  reset(): void {
    this.requests.length = 0;
    this.responder = () => ({ status: 200, body: 'ok' });
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(req: IncomingMessage): Promise<MockResponse> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const request: ReceivedRequest = {
      path: req.url ?? '/',
      headers: req.headers,
      rawBody: Buffer.concat(chunks).toString('utf8'),
      receivedAt: new Date(),
    };
    this.requests.push(request);
    const response = this.responder(request);
    if (response.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, response.delayMs));
    }
    await response.after;
    return response;
  }
}

/** A URL where nothing is listening, so connections are refused. */
export async function unusedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}/hook`;
}
