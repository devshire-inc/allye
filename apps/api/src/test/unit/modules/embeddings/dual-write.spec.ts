import { readFileSync } from 'fs';
import { join } from 'path';
import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import {
  EmbeddingsRepository,
  EMBEDDING_DIMENSIONS,
  buildMemoryEmbeddingText,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingTaskType } from '../../../../modules/embeddings/dto/generate-embedding.dto.js';
import {
  EMBEDDING_PORT,
  EmbeddingError,
  EmbeddingVersionUnavailableError,
} from '../../../../modules/llm/ports/embedding.port.js';
import { createFakeEmbeddingPort } from '../../../mocks';
import { SafeUpstreamError } from '../../../../modules/memories/domain/safe-error.js';
import { LLM_CONFIG } from '../../../../modules/llm/llm.config.js';

const V1_MODEL = 'gemini-embedding-001';
const V2_MODEL = 'openrouter:qwen/qwen3-embedding-8b@768';
const vec = (first: number) => Array.from({ length: 768 }, (_, i) => (i === 0 ? first : 0.5));
const out = (first: number, model: string) => ({ vector: vec(first), model, dimensions: 768 });

/** Port whose answer depends on options.version, like the router. */
const versionedPort = () => {
  const port = createFakeEmbeddingPort();
  const impl = async (_t: string, o?: { version?: string }) =>
    o?.version === 'v2' ? out(2, V2_MODEL) : out(1, V1_MODEL);
  port.embedDocument.mockImplementation(impl);
  port.embedQuery.mockImplementation(impl);
  return port;
};

const SECRET_TEXT = 'SECRET-DOC-TEXT-do-not-log';

describe('EmbeddingsService dual write (ALY-38.3)', () => {
  let service: EmbeddingsService;
  let port: ReturnType<typeof versionedPort>;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  let log: jest.SpyInstance;

  beforeEach(async () => {
    port = versionedPort();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmbeddingsService,
        { provide: EmbeddingsRepository, useValue: {} },
        { provide: EMBEDDING_PORT, useValue: port },
      ],
    }).compile();
    service = module.get(EmbeddingsService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const allLogged = () =>
    JSON.stringify([...warn.mock.calls, ...error.mock.calls, ...log.mock.calls]);

  describe('version plumbing', () => {
    it('default call is unchanged: no version key reaches the port', async () => {
      await service.generateEmbedding('hello');
      expect(port.embedDocument).toHaveBeenCalledWith('hello', { intent: 'document' });
    });

    it('version v2 is passed to the port and the returned label is the one recorded', async () => {
      const r = await service.generateEmbedding('hello', EmbeddingTaskType.RETRIEVAL_DOCUMENT, { version: 'v2' });
      expect(port.embedDocument).toHaveBeenCalledWith('hello', { intent: 'document', version: 'v2' });
      expect(r.model).toBe(V2_MODEL);
    });

    it('generateQueryEmbedding / generateDocumentEmbedding forward the version', async () => {
      await service.generateQueryEmbedding('q', { version: 'v2' });
      await service.generateDocumentEmbedding('d', { version: 'v2' });
      expect(port.embedDocument).toHaveBeenNthCalledWith(1, 'q', { intent: 'search_query', version: 'v2' });
      expect(port.embedDocument).toHaveBeenNthCalledWith(2, 'd', { intent: 'document', version: 'v2' });
    });

    it('a v1 and a v2 vector of the same text never share a cache entry', async () => {
      const a = await service.generateEmbedding('same');
      const b = await service.generateEmbedding('same', EmbeddingTaskType.RETRIEVAL_DOCUMENT, { version: 'v2' });
      expect(a.model).toBe(V1_MODEL);
      expect(b.model).toBe(V2_MODEL);
      expect(port.embedDocument).toHaveBeenCalledTimes(2);
      await service.generateEmbedding('same');
      await service.generateEmbedding('same', EmbeddingTaskType.RETRIEVAL_DOCUMENT, { version: 'v2' });
      expect(port.embedDocument).toHaveBeenCalledTimes(2);
    });

    it('version unavailable from generateEmbedding propagates as itself, silently', async () => {
      port.embedDocument.mockRejectedValue(new EmbeddingVersionUnavailableError('v2'));
      await expect(
        service.generateEmbedding('x', EmbeddingTaskType.RETRIEVAL_DOCUMENT, { version: 'v2' }),
      ).rejects.toBeInstanceOf(EmbeddingVersionUnavailableError);
      expect(error).not.toHaveBeenCalled();
    });
  });

  describe('embedDocumentDual', () => {
    it('returns v1 and v2 with the model label each provider returned', async () => {
      const r = await service.embedDocumentDual('doc text');
      expect(r.v1.model).toBe(V1_MODEL);
      expect(r.v2?.model).toBe(V2_MODEL);
      expect(port.embedDocument).toHaveBeenCalledWith('doc text', { intent: 'document' });
      // The v2 leg carries a derived signal and the pre-flip sub-bound (ALY-38.12).
      expect(port.embedDocument).toHaveBeenCalledWith('doc text', {
        intent: 'document',
        version: 'v2',
        signal: expect.any(AbortSignal),
        timeoutMs: 3000,
      });
    });

    it('both calls receive the same signal, timeoutMs and context; the v1 leg carries no version key', async () => {
      const signal = new AbortController().signal;
      const context = { tenantId: 'tenant-1', userId: 'user-1' };
      await service.embedDocumentDual('t', { signal, timeoutMs: 1234, context });
      expect(port.embedDocument).toHaveBeenCalledTimes(2);
      for (const call of port.embedDocument.mock.calls) {
        expect(call[1].timeoutMs).toBe(1234);
        expect(call[1].context).toBe(context);
      }
      const v1 = port.embedDocument.mock.calls.find((c) => c[1].version === undefined);
      expect(v1).toBeDefined();
      expect('version' in v1![1]).toBe(false);
      // v1 keeps the caller's signal untouched; v2 gets a derived one (ALY-38.12).
      expect(v1![1].signal).toBe(signal);
    });

    it('runs the two provider calls in parallel: two 3s providers take ~3s, not 6s (AC-14)', async () => {
      jest.useFakeTimers();
      let started = 0;
      const slow = (model: string) => async () => {
        started++;
        await new Promise((r) => setTimeout(r, 3000));
        return out(1, model);
      };
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) =>
        (o?.version === 'v2' ? slow(V2_MODEL) : slow(V1_MODEL))(),
      );
      let done = false;
      const p = service.embedDocumentDual('slow').then((r) => {
        done = true;
        return r;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(started).toBe(2); // both in flight before either finished
      await jest.advanceTimersByTimeAsync(2999);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      const r = await p;
      expect(done).toBe(true);
      expect(r.v2).not.toBeNull();
    });

    it('a v1 failure propagates (mapped like today) and the v2 result is discarded', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') return out(2, V2_MODEL);
        throw new EmbeddingError('Unavailable', { httpStatus: 503 });
      });
      await expect(service.embedDocumentDual('x')).rejects.toMatchObject({ status: 503 });
    });

    it('v1 rate limit keeps its recognisable type', async () => {
      const { GeminiRateLimitError } = await import(
        '../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service.js'
      );
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') return out(2, V2_MODEL);
        throw new EmbeddingError('RateLimited', { httpStatus: 429 });
      });
      await expect(service.embedDocumentDual('x')).rejects.toBeInstanceOf(GeminiRateLimitError);
    });

    it('a v2 failure is swallowed, counted and logged with the class only', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') throw new EmbeddingError('Timeout');
        return out(1, V1_MODEL);
      });
      expect(service.getV2WriteFailureCount()).toBe(0);
      const r = await service.embedDocumentDual(SECRET_TEXT);
      expect(r.v1.model).toBe(V1_MODEL);
      expect(r.v2).toBeNull();
      expect(service.getV2WriteFailureCount()).toBe(1);
      const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('embedding.v2.write_failed'));
      expect(line).toBeDefined();
      expect(line).toContain('class=Timeout');
      expect(allLogged()).not.toContain(SECRET_TEXT);
    });

    it('a guard violation logs the closed reason enum beside the class, never text', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') {
          throw new EmbeddingError('InvalidVector', { reason: 'served_model_mismatch' });
        }
        return out(1, V1_MODEL);
      });
      await service.embedDocumentDual(SECRET_TEXT);
      const line = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('embedding.v2.write_failed'));
      expect(line).toEqual([
        'embedding.v2.write_failed class=EmbeddingError:InvalidVector reason=served_model_mismatch',
      ]);
      expect(allLogged()).not.toContain(SECRET_TEXT);
    });

    it('a free-form reason is dropped from the log line', () => {
      service.recordV2WriteFailure('Error', 'Bad Reason: ' + SECRET_TEXT);
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['embedding.v2.write_failed class=Error']);
    });

    it('v2 not configured is silent: no counter, no alarm, no retry', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') throw new EmbeddingVersionUnavailableError('v2');
        return out(1, V1_MODEL);
      });
      const r = await service.embedDocumentDual('x');
      expect(r.v2).toBeNull();
      expect(service.getV2WriteFailureCount()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(port.embedDocument.mock.calls.filter((c) => c[1].version === 'v2')).toHaveLength(1);
    });

    it('v2Required: a v2 failure throws like v1', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') throw new EmbeddingError('Unavailable', { httpStatus: 500 });
        return out(1, V1_MODEL);
      });
      await expect(service.embedDocumentDual('x', { v2Required: true })).rejects.toMatchObject({ status: 500 });
    });

    it('v2Required: the failure is counted and logged (class only) before it is rethrown', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') throw new EmbeddingError('Unavailable', { httpStatus: 500 });
        return out(1, V1_MODEL);
      });
      await expect(service.embedDocumentDual(SECRET_TEXT, { v2Required: true })).rejects.toBeDefined();
      expect(service.getV2WriteFailureCount()).toBe(1);
      const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('embedding.v2.write_failed'));
      expect(line).toContain('EmbeddingError:Unavailable');
      expect(allLogged()).not.toContain(SECRET_TEXT);
    });

    it('v2Required: v2 not configured throws EmbeddingVersionUnavailableError', async () => {
      port.embedDocument.mockImplementation(async (_t: string, o?: { version?: string }) => {
        if (o?.version === 'v2') throw new EmbeddingVersionUnavailableError('v2');
        return out(1, V1_MODEL);
      });
      await expect(service.embedDocumentDual('x', { v2Required: true })).rejects.toBeInstanceOf(
        EmbeddingVersionUnavailableError,
      );
      // required + not configured is an alarm: it is counted and logged too.
      expect(service.getV2WriteFailureCount()).toBe(1);
      expect(warn.mock.calls.map((c) => String(c[0])).join()).toContain('class=VersionUnavailable');
    });
  });
});

describe('EmbeddingsService pre-flip v2 sub-bound (ALY-38.12, AC-03/AC-09/AC-14)', () => {
  const FULL = 8000;
  const SUB = 3000;
  let warn: jest.SpyInstance;
  let calls: Array<{ version: string; opts: any }>;

  const build = async (port: any, limits: Record<string, number> | null = { embeddingBoundMs: FULL, embeddingV2PreflipBoundMs: SUB }) => {
    const providers: any[] = [
      EmbeddingsService,
      { provide: EmbeddingsRepository, useValue: {} },
      { provide: EMBEDDING_PORT, useValue: port },
    ];
    if (limits) providers.push({ provide: LLM_CONFIG, useValue: { limits } });
    const module = await Test.createTestingModule({ providers }).compile();
    return module.get(EmbeddingsService);
  };

  /** Port whose legs are scripted per version; honours abort signals like an adapter. */
  const scripted = (v1: (o: any) => Promise<any>, v2: (o: any) => Promise<any>) => {
    const port = createFakeEmbeddingPort();
    port.embedDocument.mockImplementation(async (_t: string, o: any) => {
      const version = o?.version === 'v2' ? 'v2' : 'v1';
      calls.push({ version, opts: o });
      return version === 'v2' ? v2(o) : v1(o);
    });
    return port;
  };
  const sleep = (ms: number, value: any, o?: any) =>
    new Promise((resolve, reject) => {
      let t2: ReturnType<typeof setTimeout> | undefined;
      const t = setTimeout(() => {
        if (t2) clearTimeout(t2);
        resolve(value);
      }, ms);
      o?.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        if (t2) clearTimeout(t2);
        reject(new Error('aborted'));
      });
      if (o?.timeoutMs !== undefined && o.timeoutMs < ms) {
        t2 = setTimeout(() => {
          clearTimeout(t);
          reject(new EmbeddingError('Timeout'));
        }, o.timeoutMs);
      }
    });
  const line = () =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('embedding.v2.write_failed'));

  beforeEach(() => {
    calls = [];
    jest.useFakeTimers();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('v2 slower than the sub-bound pre-flip: v1 returned at the sub-bound, v2 null, counted as Timeout, v2 leg aborted', async () => {
    const service = await build(
      scripted(
        async () => out(1, V1_MODEL),
        // Ignores signal/timeout like a stuck provider would for 6s.
        () => new Promise((r) => setTimeout(() => r(out(2, V2_MODEL)), 6000)),
      ),
    );
    let done = false;
    const p = service.embedDocumentDual(SECRET_TEXT).then((r) => {
      done = true;
      return r;
    });
    await jest.advanceTimersByTimeAsync(SUB - 1);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const r = await p;
    expect(r.v1.model).toBe(V1_MODEL);
    expect(r.v2).toBeNull();
    expect(service.getV2WriteFailureCount()).toBe(1);
    expect(line()).toEqual(['embedding.v2.write_failed class=Timeout']);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_TEXT);
    const v2 = calls.find((c) => c.version === 'v2')!;
    expect(v2.opts.timeoutMs).toBe(SUB);
    expect(v2.opts.signal.aborted).toBe(true);
  });

  it('the sub-bound never exceeds a smaller caller timeout (min of the two)', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), (o) => sleep(5000, out(2, V2_MODEL), o)),
    );
    const p = service.embedDocumentDual('t', { timeoutMs: 1500 });
    await jest.advanceTimersByTimeAsync(1500);
    const r = await p;
    expect(r.v2).toBeNull();
    expect(calls.find((c) => c.version === 'v2')!.opts.timeoutMs).toBe(1500);
  });

  it('v2 hang (never settles) pre-flip: the helper still settles at the sub-bound with v1 and v2 null', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), () => new Promise(() => undefined)),
    );
    const p = service.embedDocumentDual('t');
    await jest.advanceTimersByTimeAsync(SUB);
    const r = await p;
    expect(r.v1.model).toBe(V1_MODEL);
    expect(r.v2).toBeNull();
    expect(service.getV2WriteFailureCount()).toBe(1);
  });

  it('v2Required (post-flip): no sub-bound, v2 gets the caller timeout and a slow v2 fails the save at the full bound', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), (o) => sleep(20000, out(2, V2_MODEL), o)),
    );
    const settled = jest.fn();
    const p = service
      .embedDocumentDual('t', { v2Required: true, timeoutMs: FULL })
      .then(() => settled('ok'), (e) => settled(e));
    await jest.advanceTimersByTimeAsync(SUB + 1000);
    expect(settled).not.toHaveBeenCalled(); // not cut at the sub-bound
    expect(calls.find((c) => c.version === 'v2')!.opts.timeoutMs).toBe(FULL);
    await jest.advanceTimersByTimeAsync(FULL - SUB - 1000);
    await p;
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0][0]).not.toBe('ok');
    // Mapped like a v1 provider failure: the safe upstream error, never the raw one.
    expect(settled.mock.calls[0][0]).toBeInstanceOf(SafeUpstreamError);
    expect(settled.mock.calls[0][0]).not.toBeInstanceOf(EmbeddingError);
    expect(service.getV2WriteFailureCount()).toBe(1);
    expect(line()).toEqual(['embedding.v2.write_failed class=EmbeddingError:Timeout']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('v2Required with v2 not configured: EmbeddingVersionUnavailableError surfaces raw, counted once', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), async () => {
        throw new EmbeddingVersionUnavailableError('v2');
      }),
    );
    await expect(service.embedDocumentDual('t', { v2Required: true })).rejects.toBeInstanceOf(
      EmbeddingVersionUnavailableError,
    );
    expect(service.getV2WriteFailureCount()).toBe(1);
    expect(line()).toEqual(['embedding.v2.write_failed class=VersionUnavailable']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('v1 slow (5s) and v2 never settles: latency is max(v1, sub-bound) = 5s, not v1 + sub-bound; v2 null, counted', async () => {
    const service = await build(
      scripted((o) => sleep(5000, out(1, V1_MODEL), o), () => new Promise(() => undefined)),
    );
    let done = false;
    const p = service.embedDocumentDual('t').then((r) => {
      done = true;
      return r;
    });
    await jest.advanceTimersByTimeAsync(4999);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const r = await p;
    expect(done).toBe(true);
    expect(r.v1.model).toBe(V1_MODEL);
    expect(r.v2).toBeNull();
    expect(service.getV2WriteFailureCount()).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('the sub-bound timer is cleared as soon as v2 settles first, not when v1 finishes', async () => {
    const service = await build(
      scripted((o) => sleep(5000, out(1, V1_MODEL), o), async () => out(2, V2_MODEL)),
    );
    const p = service.embedDocumentDual('t');
    await jest.advanceTimersByTimeAsync(10);
    expect(jest.getTimerCount()).toBe(1); // only the v1 provider's own timer
    await jest.advanceTimersByTimeAsync(5000);
    const r = await p;
    expect(r.v2?.model).toBe(V2_MODEL);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('v2 not configured pre-flip leaves no timer behind', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), async () => {
        throw new EmbeddingVersionUnavailableError('v2');
      }),
    );
    const r = await service.embedDocumentDual('t');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a v1 failure throws immediately even when v2 is still in flight, and aborts the v2 leg without counting it', async () => {
    const service = await build(
      scripted(
        async () => {
          await sleep(100, null);
          throw new EmbeddingError('Unavailable', { httpStatus: 503 });
        },
        (o) => sleep(7000, out(2, V2_MODEL), o),
      ),
    );
    const settled = jest.fn();
    const p = service.embedDocumentDual('t').catch((e) => settled(e));
    await jest.advanceTimersByTimeAsync(100);
    await p;
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0][0]).toMatchObject({ status: 503 });
    expect(calls.find((c) => c.version === 'v2')!.opts.signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10000);
    expect(service.getV2WriteFailureCount()).toBe(0);
    expect(line()).toEqual([]);
  });

  it('v1 ok and v2 fast: both returned, nothing counted, timers do not linger', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), async () => out(2, V2_MODEL)),
    );
    const r = await service.embedDocumentDual('t');
    expect(r.v1.model).toBe(V1_MODEL);
    expect(r.v2?.model).toBe(V2_MODEL);
    expect(service.getV2WriteFailureCount()).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('the caller signal reaches both legs and aborting it aborts the v2 leg', async () => {
    const service = await build(
      scripted((o) => sleep(5000, out(1, V1_MODEL), o), (o) => sleep(5000, out(2, V2_MODEL), o)),
    );
    const caller = new AbortController();
    const settled = jest.fn();
    const p = service.embedDocumentDual('t', { signal: caller.signal }).catch((e) => settled(e));
    await jest.advanceTimersByTimeAsync(10);
    const v1 = calls.find((c) => c.version === 'v1')!;
    const v2 = calls.find((c) => c.version === 'v2')!;
    expect(v1.opts.signal).toBe(caller.signal);
    expect(v2.opts.signal.aborted).toBe(false);
    caller.abort();
    await jest.advanceTimersByTimeAsync(0);
    await p;
    expect(v2.opts.signal.aborted).toBe(true);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('an already aborted caller signal reaches the v2 leg aborted', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), async () => out(2, V2_MODEL)),
    );
    const caller = new AbortController();
    caller.abort();
    await service.embedDocumentDual('t', { signal: caller.signal });
    expect(calls.find((c) => c.version === 'v2')!.opts.signal.aborted).toBe(true);
  });

  it('without an LLM config the sub-bound defaults to 3000 ms', async () => {
    const service = await build(
      scripted(async () => out(1, V1_MODEL), () => new Promise(() => undefined)),
      null,
    );
    const p = service.embedDocumentDual('t');
    await jest.advanceTimersByTimeAsync(2999);
    let done = false;
    void p.then(() => (done = true));
    await jest.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toMatchObject({ v2: null });
  });

  describe('batchGenerateEmbeddingsV2Preflip (ALY-38.10, D-62)', () => {
    const batchPort = (impl: (texts: string[], o: any) => Promise<any>) => {
      const port = createFakeEmbeddingPort();
      port.embedDocuments.mockImplementation(async (t: string[], o: any) => {
        calls.push({ version: o?.version ?? 'v1', opts: o });
        return impl(t, o);
      });
      return port;
    };
    const rows = (texts: string[]) => texts.map(() => out(2, V2_MODEL));

    it('ok: returns the v2 rows with the labels the port returned, version v2 and the sub-bound sent', async () => {
      const service = await build(batchPort(async (t) => rows(t)));
      const r = await service.batchGenerateEmbeddingsV2Preflip(['a', 'b'], EmbeddingTaskType.RETRIEVAL_DOCUMENT, {
        context: { tenantId: 't', userId: 'u' },
      });
      expect(r).toHaveLength(2);
      expect(r![0].model).toBe(V2_MODEL);
      expect(calls[0].opts).toMatchObject({
        version: 'v2',
        intent: 'document',
        timeoutMs: SUB,
        context: { tenantId: 't', userId: 'u' },
      });
      expect(service.getV2WriteFailureCount()).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('hang: resolves null at the sub-bound, counted once as Timeout, leg aborted, no timers left', async () => {
      const service = await build(batchPort(() => new Promise(() => undefined)));
      let done = false;
      const p = service.batchGenerateEmbeddingsV2Preflip(['a']).then((r) => {
        done = true;
        return r;
      });
      await jest.advanceTimersByTimeAsync(SUB - 1);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await expect(p).resolves.toBeNull();
      expect(service.getV2WriteFailureCount()).toBe(1);
      expect(line()).toEqual(['embedding.v2.write_failed class=Timeout']);
      expect(calls[0].opts.signal.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('not configured: null, silent (no count, no log), no timers left', async () => {
      const service = await build(
        batchPort(async () => {
          throw new EmbeddingVersionUnavailableError('v2');
        }),
      );
      await expect(service.batchGenerateEmbeddingsV2Preflip(['a'])).resolves.toBeNull();
      expect(service.getV2WriteFailureCount()).toBe(0);
      expect(line()).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('provider failure: null, counted once with the closed class, never the message', async () => {
      const service = await build(
        batchPort(async () => {
          throw new EmbeddingError('Unavailable', { httpStatus: 503 });
        }),
      );
      await expect(service.batchGenerateEmbeddingsV2Preflip([SECRET_TEXT])).resolves.toBeNull();
      expect(service.getV2WriteFailureCount()).toBe(1);
      expect(line()).toEqual(['embedding.v2.write_failed class=EmbeddingError:Unavailable']);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_TEXT);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('a smaller caller timeout wins over the sub-bound', async () => {
      const service = await build(batchPort(() => new Promise(() => undefined)));
      const p = service.batchGenerateEmbeddingsV2Preflip(['a'], EmbeddingTaskType.RETRIEVAL_DOCUMENT, { timeoutMs: 1000 });
      await jest.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toBeNull();
      expect(calls[0].opts.timeoutMs).toBe(1000);
    });

    it('does not change the v1 batch call (no version key reaches the port)', async () => {
      const port = batchPort(async (t) => t.map(() => out(1, V1_MODEL)));
      const service = await build(port);
      await service.batchGenerateEmbeddings(['a']);
      expect(calls[0].opts.version).toBeUndefined();
      expect('version' in calls[0].opts).toBe(false);
    });
  });

  it('recordV2WriteFailure counts and logs the class only', async () => {
    const service = await build(scripted(async () => out(1, V1_MODEL), async () => out(2, V2_MODEL)));
    service.recordV2WriteFailure('UnusableResult');
    expect(service.getV2WriteFailureCount()).toBe(1);
    expect(line()).toEqual(['embedding.v2.write_failed class=UnusableResult']);
    service.recordV2WriteFailure('bad class with SECRET text');
    expect(line()[1]).toBe('embedding.v2.write_failed class=Error');
  });
});

describe('EmbeddingsRepository v2 writes (ALY-38.3)', () => {
  let repository: EmbeddingsRepository;
  let prisma: { $executeRaw: jest.Mock };
  const V1 = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Number(((i + 1) / 1000).toFixed(3)));
  const V2 = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Number(((i + 7) / 1000).toFixed(3)));
  const lit = (v: number[]) => `[${v.join(',')}]`;
  const sql = (call = 0) => {
    const q = prisma.$executeRaw.mock.calls[call][0] as { strings: string[]; values: unknown[] };
    return { text: q.strings.join('?').replace(/\s+/g, ' '), values: q.values };
  };

  beforeEach(async () => {
    prisma = { $executeRaw: jest.fn().mockResolvedValue(1) };
    const module = await Test.createTestingModule({
      providers: [EmbeddingsRepository, { provide: PrismaService, useValue: prisma }],
    }).compile();
    repository = module.get(EmbeddingsRepository);
  });

  it('updateMemoryEmbeddingV2 keeps the actor, hash and onlyIfMissing guards, all bound', async () => {
    const hash = embeddedTextHash('T', 'C');
    const n = await repository.updateMemoryEmbeddingV2('user-1', 'tenant-1', 'mem-1', {
      embedding: V2,
      model: V2_MODEL,
      expectedContentHash: hash,
      onlyIfMissing: true,
    });
    expect(n).toBe(1);
    const { text, values } = sql();
    expect(text).toContain('UPDATE memories');
    expect(text).toContain('user_id = ?');
    expect(text).toContain('embedding_v2 IS NULL');
    expect(text).toContain('embedding_v2 = ?::vector');
    expect(text).toContain('embedding_model_v2 = ?');
    expect(text).toContain('embedded_at_v2 = NOW()');
    expect(values).toEqual(expect.arrayContaining([lit(V2), V2_MODEL, 'mem-1', 'user-1', hash]));
    expect(text).not.toContain('mem-1');
    expect(text).not.toContain('user-1');
  });

  it('updateMemoryEmbeddingV2 requires a staleness guard', async () => {
    await expect(
      repository.updateMemoryEmbeddingV2('user-1', 'tenant-1', 'mem-1', { embedding: V2, model: V2_MODEL }),
    ).rejects.toThrow(/guard/);
  });

  it('text builders match the hash the SQL guard recomputes', () => {
    expect(buildMemoryEmbeddingText('T', 'C')).toBe('T\n\nC');
    expect(buildMemoryEmbeddingText(null, 'C')).toBe('\n\nC');
    expect(embeddedTextHash('T', 'C')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('embeddings sources (AC-11 ratchet)', () => {
  const root = join(__dirname, '../../../../../');
  const files = [
    'src/modules/embeddings/infrastructure/embeddings.repository.ts',
    'src/modules/embeddings/embeddings.controller.ts',
  ];
  const read = (f: string) => readFileSync(join(root, f), 'utf8');

  it.each(files)('%s has no unsafe raw SQL', (f) => {
    expect(read(f)).not.toMatch(/\$executeRawUnsafe|\$queryRawUnsafe/);
  });
});
