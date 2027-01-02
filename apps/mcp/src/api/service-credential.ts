import { getLogger } from '../logging.ts';
import { newRequestId, record503, type Cause } from '../observability.ts';
import { McpHttpError } from './errors.ts';

const logger = getLogger('allye_mcp.auth.client_credentials');

/** Form encoding of RFC 6749 for the client id and secret. */
const formEncode = (value: string): string => new URLSearchParams([['', value]]).toString().slice(1);

/**
 * The credential of this server for the API (OAuth client credentials). One instance serves every
 * request: requests that come together share one fetch, and a failure is not remembered.
 */
export class ServiceCredential {
  readonly #tokenUrl: string;
  readonly #authorization: string;
  readonly #resource: string;
  #token: { value: string; expiresAt: number } | undefined;
  #fetching: Promise<string> | undefined;

  constructor(options: { issuer: string; clientId: string; clientSecret: string; resource: string }) {
    this.#tokenUrl = `${options.issuer.replace(/\/+$/, '')}/token`;
    const pair = `${formEncode(options.clientId)}:${formEncode(options.clientSecret)}`;
    this.#authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
    this.#resource = options.resource;
  }

  /** The token, renewed once it has under 30 seconds left. */
  async get(): Promise<string> {
    if (this.#token && performance.now() < this.#token.expiresAt - 30_000) return this.#token.value;
    this.#fetching ??= this.#fetch().finally(() => {
      this.#fetching = undefined;
    });
    return this.#fetching;
  }

  /** Forgets `refused`, unless another request already replaced it. */
  invalidate(refused: string): void {
    if (this.#token?.value === refused) this.#token = undefined;
  }

  async #fetch(): Promise<string> {
    const requestId = newRequestId();
    const started = performance.now();
    const unavailable = (cause: Cause, message: string, status?: number, error?: unknown): McpHttpError => {
      record503({
        logger,
        site: 'token_endpoint',
        cause,
        requestId,
        method: 'POST',
        endpoint: new URL(this.#tokenUrl).pathname,
        elapsedMs: performance.now() - started,
        status,
        error,
      });
      return new McpHttpError(503, 'MCP_AUTH_UNAVAILABLE', message, { requestId, reachedApi: false });
    };

    let status: number;
    let text: string;
    try {
      const response = await fetch(this.#tokenUrl, {
        method: 'POST',
        headers: {
          Authorization: this.#authorization,
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Request-Id': requestId,
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          scope: 'mcp:delegate',
          resource: this.#resource,
        }).toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw unavailable(
        'token_endpoint_unreachable',
        'The internal authentication service is unavailable.',
        undefined,
        error,
      );
    }
    if (status !== 200) {
      throw unavailable(
        'token_endpoint_refused',
        'The internal authentication service refused the service credential.',
        status,
      );
    }

    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      throw unavailable(
        'token_endpoint_invalid',
        'The internal authentication service returned an invalid response.',
        status,
      );
    }
    const { access_token: token, expires_in: seconds } = answer as Record<string, unknown>;
    if (typeof token !== 'string' || !token.trim()) {
      throw unavailable(
        'token_endpoint_invalid',
        'The internal authentication response did not contain an access token.',
        status,
      );
    }
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
      throw unavailable(
        'token_endpoint_invalid',
        'The internal authentication response had an invalid expiry.',
        status,
      );
    }
    this.#token = { value: token.trim(), expiresAt: performance.now() + seconds * 1000 };
    logger.debug('Client credentials token obtained', { expires_in: seconds });
    return this.#token.value;
  }
}
