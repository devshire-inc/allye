import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ApiCall {
  method: string;
  path: string;
  query: [string, string][];
  body: unknown;
  team: string | null;
}

export interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  /** `timeout`: no answer. `drop`: the connection breaks after the request arrived. */
  fault?: 'timeout' | 'drop';
}

export type Responder = (call: ApiCall, request: IncomingMessage) => Reply | Promise<Reply>;

/** A server on this machine in place of the API and the sign-in service. It keeps every call and its headers. */
export class FakeApi {
  readonly calls: ApiCall[] = [];
  readonly headers: IncomingMessage['headers'][] = [];
  #respond: Responder;
  readonly #server: Server;

  private constructor(respond: Responder) {
    this.#respond = respond;
    this.#server = createServer((request, response) => void this.#answer(request, response));
  }

  static async start(respond: Responder = () => ({ status: 404 })): Promise<FakeApi> {
    const api = new FakeApi(respond);
    await new Promise<void>((resolve) => api.#server.listen(0, '127.0.0.1', resolve));
    return api;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** Answers in another way from now on, and forgets the calls. */
  use(respond: Responder): void {
    this.#respond = respond;
    this.calls.length = 0;
    this.headers.length = 0;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const isForm = request.headers['content-type']?.startsWith('application/x-www-form-urlencoded');
    const call: ApiCall = {
      method: request.method ?? '',
      path: url.pathname,
      query: [...url.searchParams],
      body: text === '' ? null : isForm ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text),
      team: (request.headers['x-team-id'] as string | undefined) ?? null,
    };
    this.calls.push(call);
    this.headers.push(request.headers);
    const reply = await this.#respond(call, request);
    if (reply.fault === 'timeout') return;
    if (reply.fault === 'drop') {
      request.socket.destroy();
      return;
    }
    const status = reply.status ?? 200;
    response.writeHead(status, { 'Content-Type': 'application/json', ...reply.headers });
    response.end(status === 204 ? undefined : (reply.raw ?? JSON.stringify(reply.body ?? null)));
  }
}

/** An address where nothing listens. */
export async function closedAddress(): Promise<string> {
  const api = await FakeApi.start();
  const { url } = api;
  await api.stop();
  return url;
}
