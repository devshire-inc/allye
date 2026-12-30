import { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

const KEY = 're_throwaway_key_0000';
const FROM = 'Allye <no-reply@mail.example.test>';
const RECIPIENT = 'person.private@example.test';

function configOf(values: Record<string, string | undefined>) {
  return { get: (name: string) => values[name] } as never;
}

function message(over: Record<string, unknown> = {}) {
  return {
    to: RECIPIENT,
    subject: 'Subject line',
    html: '<p>Hello</p>',
    text: 'Hello',
    type: 'invite' as const,
    ...over,
  };
}

describe('MailService (ALY-225.1, D-02, AC-16, AC-20, NFR-02)', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  let logged: unknown[][];

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{"id":"x"}' });
    global.fetch = fetchMock as never;
    logged = [];
    for (const method of ['logError', 'logWarn', 'logInfo', 'logDebug', 'logOperationFailed'] as const) {
      jest.spyOn(LoggerService, method).mockImplementation(((...args: unknown[]) => { logged.push(args); }) as never);
    }
    jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args); });
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args); });
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const service = (values: Record<string, string | undefined> = { RESEND_API_KEY: KEY, MAIL_FROM: FROM }) =>
    new MailService(configOf(values));

  it('POSTs one JSON message to Resend with the key only in Authorization and no tracking fields', async () => {
    const result = await service({ RESEND_API_KEY: KEY, MAIL_FROM: FROM, MAIL_REPLY_TO: 'help@example.test' }).send(message());

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      from: FROM,
      to: [RECIPIENT],
      subject: 'Subject line',
      html: '<p>Hello</p>',
      text: 'Hello',
      reply_to: 'help@example.test',
    });
    expect(init.body).not.toContain(KEY);
    expect(init.body).not.toMatch(/track/i);
  });

  it('omits reply_to when MAIL_REPLY_TO is not configured', async () => {
    await service().send(message());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('reply_to');
  });

  it.each([500, 502, 429, 401])('maps a %s answer to MAIL_UNAVAILABLE, logs mail_failed without the recipient or key, no retry', async (status) => {
    fetchMock.mockResolvedValue({
      ok: false,
      status,
      text: async () => `{"message":"invalid to ${RECIPIENT} with key ${KEY}"}`,
      json: async () => ({ message: `invalid to ${RECIPIENT}` }),
    });

    const result = await service().send(message({ type: 'recovery' }));

    expect(result).toEqual({ ok: false, code: 'MAIL_UNAVAILABLE' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const dump = JSON.stringify(logged);
    expect(logged.length).toBeGreaterThan(0);
    expect(dump).toContain('mail_failed');
    expect(dump).toContain('recovery');
    expect(dump).toContain(String(status));
    expect(dump).not.toContain(RECIPIENT);
    expect(dump).not.toContain('person.private');
    expect(dump).not.toContain(KEY);
    expect(dump).not.toContain('Subject line');
  });

  it('maps a network error to MAIL_UNAVAILABLE and never logs the error text', async () => {
    fetchMock.mockRejectedValue(new Error(`socket hang up for ${RECIPIENT} ${KEY}`));

    const result = await service().send(message());

    expect(result).toEqual({ ok: false, code: 'MAIL_UNAVAILABLE' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const dump = JSON.stringify(logged);
    expect(dump).toContain('mail_failed');
    expect(dump).not.toContain(RECIPIENT);
    expect(dump).not.toContain(KEY);
  });

  it('aborts after 5 seconds (AbortSignal.timeout) and maps the abort to MAIL_UNAVAILABLE', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation((_url: string, init: { signal: AbortSignal }) =>
      Promise.reject(Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError', signal: init.signal })));

    const result = await service().send(message());

    expect(timeoutSpy).toHaveBeenCalledWith(5000);
    expect(result).toEqual({ ok: false, code: 'MAIL_UNAVAILABLE' });
    expect(JSON.stringify(logged)).toContain('mail_failed');
  });

  it.each([
    ['key missing', { MAIL_FROM: FROM }],
    ['from missing', { RESEND_API_KEY: KEY }],
    ['both blank', { RESEND_API_KEY: '  ', MAIL_FROM: '' }],
  ])('fails closed without calling the provider when %s', async (_name, values) => {
    const mail = service(values as Record<string, string>);
    const result = await mail.send(message());

    expect(result).toEqual({ ok: false, code: 'MAIL_UNAVAILABLE' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.stringify(logged)).toContain('mail_failed');
    expect(JSON.stringify(logged)).not.toContain(RECIPIENT);
  });

  it('never throws, even when the logger itself fails', async () => {
    fetchMock.mockRejectedValue(new Error('boom'));
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => { throw new Error('logger down'); });

    await expect(service().send(message())).resolves.toEqual({ ok: false, code: 'MAIL_UNAVAILABLE' });
  });
});
