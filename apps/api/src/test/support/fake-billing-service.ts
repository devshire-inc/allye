import { createHash, createPublicKey, verify } from 'node:crypto';
import { statementSigner } from './statement-signer.js';

export interface ReceivedRequest {
  method: string;
  path: string;
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  body: Record<string, unknown>;
  rawBody: string;
}

export type FakeAnswer = { status?: number; body: unknown } | Response | 'no answer';

/**
 * The billing service as the API sees it (ALY-380 D-143), in the place of the network call: it checks the signature of each request and
 * answers what the test wants. Its keys, and the one of the API, are made at the start of the test.
 */
export function fakeBillingService() {
  const { settings, statement } = statementSigner();
  const requestKey = createPublicKey(settings.requestKey.key);
  const received: ReceivedRequest[] = [];
  const answers = new Map<string, (request: ReceivedRequest) => FakeAnswer | Promise<FakeAnswer>>();

  const fetchMock = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== settings.url) throw new Error(`The test called ${url.origin}`);
    const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const [header, claims, signature] = token.split('.');
    if (!verify(null, Buffer.from(`${header}.${claims}`), requestKey, Buffer.from(signature, 'base64url'))) return Response.json({ code: 'NOT_SIGNED' }, { status: 401 });
    const rawBody = typeof init.body === 'string' ? init.body : '';
    const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;
    const request: ReceivedRequest = {
      method: init.method ?? 'GET', path: url.pathname + url.search, header: read(header), claims: read(claims), rawBody,
      body: rawBody === '' ? {} : (JSON.parse(rawBody) as Record<string, unknown>),
    };
    const hash = createHash('sha256').update(rawBody).digest('base64url');
    if (request.claims.bodySha256 !== hash || request.claims.path !== request.path || request.claims.method !== request.method) return Response.json({}, { status: 401 });
    received.push(request);
    const name = request.path.replace(/^\/v1\/(organizations\/[^/]+\/)?/, '');
    const answer = (await answers.get(name)?.(request)) ?? 'no answer';
    if (answer === 'no answer') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return answer instanceof Response ? answer : Response.json(answer.body, { status: answer.status ?? 200 });
  };

  return {
    settings,
    statement,
    received,
    /** Sets the answer to a request by its last part, such as `change` or `change/preview`. Without one nothing answers. */
    on: (name: string, answer: FakeAnswer | ((request: ReceivedRequest) => FakeAnswer | Promise<FakeAnswer>)) => {
      answers.set(name, typeof answer === 'function' ? answer : () => answer);
    },
    /** Takes the place of the network. */
    start: () => jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as typeof fetch),
    reset: () => {
      received.length = 0;
      answers.clear();
    },
  };
}
