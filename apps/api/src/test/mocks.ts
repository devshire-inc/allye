import { LlmError } from '../modules/llm/ports/llm.port';
// Simple mocks for testing
export const createMockModule = (Class: any) => {
  const mock: Record<string, jest.Mock> = {};
  const methods = Object.getOwnPropertyNames(Class.prototype).filter(
    name => name !== 'constructor'
  );
  
  methods.forEach(method => {
    mock[method] = jest.fn();
  });
  
  return mock;
};

// Mock for I18nService
export const createMockI18nService = () => ({
  translate: jest.fn((key: string) => key),
});

// Mock for LoggerService
export const createMockLoggerService = () => ({
  log: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
});

// Mock for Request
export const createMockRequest = () => ({
  user: {
    id: 'test-user-id',
    tenant_id: 'test-tenant-id',
    team_id: 'test-team-id',
  },
  headers: {},
  method: 'GET',
  url: '/test',
});

// Mock for Response
export const createMockResponse = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  send: jest.fn().mockReturnThis(),
});

// ALY-37: fakes for the LLM and embedding ports (no provider SDK, no network).
export const createFakeLlmPort = (
  result: Record<string, unknown> = {},
) => ({
  generateJson: jest.fn().mockResolvedValue({
    data: {},
    usage: { inputTokens: null, outputTokens: null },
    costUsd: null,
    requestedModel: 'fake-model',
    servedModel: 'fake-model',
    servedProvider: 'fake',
    finishReason: 'stop',
    durationMs: 0,
    ...result,
  }),
});

export const createFakeEmbeddingPort = (dimensions = 768) => {
  const vector = () => Array.from({ length: dimensions }, () => 0.01);
  const embed = () =>
    jest.fn().mockImplementation(async () => ({
      vector: vector(),
      model: 'fake-embedding',
      dimensions,
    }));
  const embedDocuments = jest
    .fn()
    .mockImplementation(async (texts: string[]) =>
      texts.map(() => ({
        vector: vector(),
        model: 'fake-embedding',
        dimensions,
      })),
    );
  return { embedDocument: embed(), embedQuery: embed(), embedDocuments };
};

/**
 * Emulates what the real adapters hand a service for a raw model text: a
 * parsed `data` (tolerant of fences/prose, objects and arrays) or an
 * InvalidOutput LlmError when it is empty or not JSON. Lets specs keep the
 * payloads they always used while the service only sees the LlmPort.
 */
export const llmResultFromText = (
  text: string,
  result: Record<string, unknown> = {},
) => {
  const tryParse = (t: string): { ok: boolean; value?: unknown } => {
    try {
      return { ok: true, value: JSON.parse(t) };
    } catch {
      return { ok: false };
    }
  };
  let data: unknown;
  const direct = typeof text === 'string' && text.trim() !== '' ? tryParse(text) : { ok: false };
  if (direct.ok) {
    data = direct.value;
  } else {
    if (typeof text !== 'string' || text.trim() === '') {
      throw new LlmError('InvalidOutput', { reason: 'empty' });
    }
    const spans: Array<[number, number]> = [];
    const o = text.indexOf('{');
    const c = text.lastIndexOf('}');
    if (o !== -1 && c > o) spans.push([o, c]);
    const ao = text.indexOf('[');
    const ac = text.lastIndexOf(']');
    if (ao !== -1 && ac > ao) spans.push([ao, ac]);
    spans.sort((x, y) => x[0] - y[0]);
    let found = false;
    for (const [start, end] of spans) {
      const r = tryParse(text.slice(start, end + 1));
      if (r.ok) {
        data = r.value;
        found = true;
        break;
      }
    }
    if (!found) throw new LlmError('InvalidOutput', { reason: 'not_json' });
  }
  return {
    data,
    usage: { inputTokens: null, outputTokens: null },
    costUsd: null,
    requestedModel: 'fake-model',
    servedModel: 'fake-model',
    servedProvider: 'fake',
    finishReason: 'stop',
    durationMs: 0,
    ...result,
  };
};

/** Queues one model text on a fake LlmPort (resolved or InvalidOutput). */
export const queueLlmText = (
  port: { generateJson: jest.Mock },
  text: string,
): void => {
  port.generateJson.mockImplementationOnce(async () => llmResultFromText(text));
};
