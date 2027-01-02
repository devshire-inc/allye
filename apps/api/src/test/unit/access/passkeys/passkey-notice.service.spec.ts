import { AuthModule } from '../../../../access/auth/auth.module.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { turnPasskeysOn } from '../../../support/passkey-table.js';
import { captureLogs, findLeaks, type LogCapture } from '../auth-bridge/fake-gotrue.js';

const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'ana@example.test', status: 'active' };

describe('the notice of a changed passkey (ALY-404 BR-12, AC-19)', () => {
  let restore: () => void;
  let logs: LogCapture;
  let sent: jest.SpyInstance;
  const settings: Record<string, string> = {};
  const findUnique = jest.fn();

  beforeEach(() => {
    restore = turnPasskeysOn();
    logs = captureLogs();
    Object.assign(settings, { AUTH_OWN_MAIL_ENABLED: 'true', RESEND_API_KEY: 'throwaway', MAIL_FROM: 'Allye <no-reply@example.test>' });
    findUnique.mockReset().mockResolvedValue(ANA);
    sent = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
  });
  afterEach(() => {
    logs.restore();
    restore();
    delete process.env.AUTH_PASSWORDS_ENDED;
    jest.restoreAllMocks();
  });

  const config = { get: (name: string) => settings[name] } as never;
  const notice = () => new PasskeyNoticeService({ user: { findUnique } } as never, new MailService(config), config);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const mails = () => sent.mock.calls.map(([, request]) => JSON.parse((request as { body: string }).body) as { to: string[]; subject: string; text: string });
  const failures = () => logs.calls().filter(({ args }) => args[0] === 'auth_mail_failed').map(({ args }) => (args[1] as { data: unknown }).data);

  it('comes from AuthModule, for the reset of an administrator and for the passkey routes', () => {
    for (const list of ['providers', 'exports']) expect(Reflect.getMetadata(list, AuthModule)).toContain(PasskeyNoticeService);
  });

  it('goes to the address of the account, and the caller waits for nothing', async () => {
    let arrive!: (row: typeof ANA) => void;
    findUnique.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    expect(notice().tell(ANA.id, 'added')).toBeUndefined();
    expect(mails()).toEqual([]);
    arrive(ANA);
    await settle();
    expect(mails()).toEqual([expect.objectContaining({ to: [ANA.email], subject: 'A passkey was added to your Allye account', text: expect.stringContaining('change your password') })]);
    expect(failures()).toEqual([]);
  });

  it('speaks of no password once passwords ended', async () => {
    process.env.AUTH_PASSWORDS_ENDED = 'true';
    notice().tell(ANA.id, 'removed');
    await settle();
    expect(mails()[0].text).not.toMatch(/password/i);
  });

  it.each<[string, () => void]>([
    ['own mail is off', () => void (settings.AUTH_OWN_MAIL_ENABLED = 'false')],
    ['passkeys are off', () => void (process.env.PASSKEY_RP_ID = '')],
    ['the account is deleted', () => void findUnique.mockResolvedValue({ ...ANA, status: 'deleted' })],
    ['there is no account', () => void findUnique.mockResolvedValue(null)],
  ])('sends nothing when %s', async (_what, change) => {
    change();
    notice().tell(ANA.id, 'reset_by_admin');
    await settle();
    expect(mails()).toEqual([]);
    expect(failures()).toEqual([]);
  });

  it('a failure is only logged, without the person or the address', async () => {
    sent.mockImplementation(async () => new Response('{}', { status: 500 }));
    notice().tell(ANA.id, 'added');
    await settle();
    findUnique.mockRejectedValue(new Error(`no row for ${ANA.email}`));
    notice().tell(ANA.id, 'added');
    await settle();
    expect(failures()).toEqual([
      { event: 'auth_mail_failed', type: 'passkey_changed', code: 'MAIL_UNAVAILABLE' },
      { event: 'auth_mail_failed', type: 'passkey_changed', code: 'error' },
    ]);
    expect(findLeaks(logs.text(), [ANA.id, ANA.email])).toEqual([]);
  });
});
