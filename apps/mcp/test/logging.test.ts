import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureLogging, getLogger, wantsJsonLog } from '../src/logging.ts';
import { classifyFetchError, newRequestId, record503, unavailableCounts } from '../src/observability.ts';
import { closedAddress, FakeApi } from './support/fake-api.ts';

let lines: string[];
const write = (line: string): void => void lines.push(line);
const parsed = (): Record<string, unknown>[] => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
beforeEach(() => {
  lines = [];
  configureLogging({ level: 'DEBUG', json: true, write });
});
afterEach(() => vi.restoreAllMocks());

describe('log lines', () => {
  it('have the fields that the log searches use', () => {
    getLogger('allye_mcp.test').info('hello', { status: 200, missing: undefined });
    expect(parsed()).toEqual([
      {
        asctime: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/),
        levelname: 'INFO',
        name: 'allye_mcp.test',
        message: 'hello',
        status: 200,
        level: 'info',
        logger: 'allye_mcp.test',
      },
    ]);
  });

  it.each([true, false])('never hold a token, whole or in part (JSON: %s)', (json) => {
    configureLogging({ level: 'DEBUG', json, write });
    const jwt = 'eyJhbGciOiJ.eyJzdWIiOiI.c2lnbmF0dXJl';
    const text = `with fnx_0123456789ab.secretpart, alyh_abcdefgh1234, pat_abcdefgh1234 and Bearer ${jwt}; compat_mode is on`;
    getLogger('test').error(text, { field: text });
    expect(lines.join('')).toContain('with [redacted], [redacted], [redacted] and Bearer [redacted]; compat_mode is on');
    expect(lines.join('')).not.toMatch(/secretpart|abcdefgh|eyJ|c2ln/);
  });

  it('leave out the levels below the chosen one', () => {
    configureLogging({ level: 'WARNING', json: false, write });
    getLogger('test').info('quiet');
    getLogger('test').warning('loud');
    expect(lines).toEqual([expect.stringMatching(/ \| test \| WARNING \| loud\n$/)]);
  });

  it('go to standard error, never to standard output', () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const error = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    configureLogging({ level: 'INFO', json: true });
    getLogger('test').info('hello');
    expect(error).toHaveBeenCalledOnce();
    expect(out).not.toHaveBeenCalled();
  });

  it('are JSON on Railway and in production', () => {
    expect([{}, { RAILWAY_ENVIRONMENT: 'x' }, { PRODUCTION: '1' }].map(wantsJsonLog)).toEqual([false, true, true]);
  });
});

describe('a 503', () => {
  it('is one error line and one count, without any text of the error', () => {
    const key = 'token_endpoint token_endpoint_refused';
    const before = unavailableCounts().get(key) ?? 0;
    const inner = Object.assign(new Error('connect canary'), { code: 'ECONNREFUSED' });
    record503({
      logger: getLogger('allye_mcp.test'),
      site: 'token_endpoint',
      cause: 'token_endpoint_refused',
      requestId: 'mcp-request-1',
      method: 'POST',
      endpoint: '/oauth/v2/token',
      elapsedMs: 12.345,
      status: 401,
      apiCode: 'bad\ncanary',
      error: new TypeError('canary', { cause: inner }),
    });
    const [error, metric] = parsed();
    expect(error).toMatchObject({
      levelname: 'ERROR',
      service: 'allye-mcp',
      site: 'token_endpoint',
      cause: 'token_endpoint_refused',
      request_id: 'mcp-request-1',
      method: 'POST',
      endpoint: '/oauth/v2/token',
      elapsed_ms: 12.3,
      status: 401,
      api_code: 'invalid',
      error_class: 'TypeError',
      error_chain: 'Error(ECONNREFUSED)',
    });
    expect(error?.message).toMatch(/^MCP 503 site=token_endpoint cause=token_endpoint_refused request_id=mcp-request-1 /);
    expect(metric).toMatchObject({ message: 'allye_503_total', logger: 'allye_mcp.metrics', value: 1, site: 'token_endpoint' });
    expect(lines).toHaveLength(2);
    expect(lines.join('')).not.toContain('canary');
    expect(unavailableCounts().get(key)).toBe(before + 1);
  });

  it('has an id of its own', () => {
    expect(newRequestId()).toMatch(/^mcp-request-[0-9a-f-]{36}$/);
    expect(newRequestId()).not.toBe(newRequestId());
  });
});

describe('the reason of a failed request', () => {
  const failureOf = async (url: string, timeoutMs = 5000) =>
    fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).then(
      () => undefined,
      (error: unknown) => classifyFetchError(error),
    );

  it('separates a request that was not sent from one with an unknown outcome', async () => {
    const api = await FakeApi.start(({ path }) => ({ fault: path === '/slow' ? 'timeout' : 'drop' }));
    expect(await failureOf(await closedAddress())).toBe('connect_error');
    expect(await failureOf('http://host.invalid/')).toBe('connect_error');
    expect(await failureOf(`${api.url}/slow`, 50)).toBe('read_timeout');
    expect(await failureOf(`${api.url}/drop`)).toBe('connection_dropped');
    await api.stop();
  });

  it('counts a broken connection after the request as sent', () => {
    const late = Object.assign(new Error('read'), { code: 'ETIMEDOUT', syscall: 'read' });
    const early = Object.assign(new Error('connect'), { code: 'ETIMEDOUT', syscall: 'connect' });
    expect(classifyFetchError(new TypeError('failed', { cause: late }))).toBe('connection_dropped');
    expect(classifyFetchError(new TypeError('failed', { cause: early }))).toBe('connect_timeout');
    expect(classifyFetchError(new TypeError('bad header'))).toBe('request_error');
  });
});
