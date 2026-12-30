import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { SessionEndService } from '../../../../access/auth/session-end.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { createMockI18nService } from '../../../mocks.js';

jest.mock('../../../../config/environments.js', () => ({
  getFrontendUrl: jest.fn().mockReturnValue('https://app.test.com'),
}));
const logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});

const SAFE_MESSAGE =
  'If the email exists in our database, you will receive instructions to reset your password.';

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

describe('PasswordService.forgotPassword with AUTH_OWN_MAIL_ENABLED=true (ALY-225.4)', () => {
  let service: PasswordService;
  let supabase: Record<string, jest.Mock>;
  let prisma: { user: { findUnique: jest.Mock } };
  let links: Record<string, jest.Mock>;
  let mail: { send: jest.Mock };
  let ownMail: boolean;
  const dto = { email: 'User@Example.com' };

  beforeEach(async () => {
    logError.mockClear();
    ownMail = true;
    supabase = { resetPasswordForEmail: jest.fn() };
    prisma = { user: { findUnique: jest.fn().mockResolvedValue({ id: 'u1', email: dto.email, status: 'active' }) } };
    links = {
      issue: jest.fn().mockResolvedValue({ linkToken: 'tok_rec-1', expiresAt: new Date() }),
      checkMailCap: jest.fn().mockResolvedValue(true),
    };
    mail = { send: jest.fn().mockResolvedValue({ ok: true }) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PasswordService,
        { provide: SessionEndService, useValue: { endAll: jest.fn() } },
        { provide: SupabaseService, useValue: supabase },
        { provide: PrismaService, useValue: prisma },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: LinkService, useValue: links },
        { provide: MailService, useValue: mail },
        { provide: ConfigService, useValue: { get: (k: string) => (k === 'AUTH_OWN_MAIL_ENABLED' ? String(ownMail) : undefined) } },
      ],
    }).compile();
    service = module.get(PasswordService);
  });

  it('AC-04: a known email issues a recovery link and mails it on the app domain, Supabase mail untouched', async () => {
    await expect(service.forgotPassword(dto)).resolves.toEqual({ message: SAFE_MESSAGE });
    await flush();

    expect(links.checkMailCap).toHaveBeenCalledWith('recovery', dto.email, undefined, 'neutral');
    expect(links.issue).toHaveBeenCalledWith('recovery', 'u1');
    const sent = mail.send.mock.calls[0][0];
    expect(sent.to).toBe(dto.email);
    expect(sent.type).toBe('recovery');
    expect(sent.text).toContain('https://app.test.com/reset-password?t=tok_rec-1');
    expect(sent.html + sent.text).not.toMatch(/supabase/i);
    expect(supabase.resetPasswordForEmail).not.toHaveBeenCalled();
  });

  it('AC-04/BR-03: known, unknown, deleted, failing mailer and failing lookup answer identically', async () => {
    const bodies = [];
    bodies.push(await service.forgotPassword(dto));
    prisma.user.findUnique.mockResolvedValue(null);
    bodies.push(await service.forgotPassword(dto));
    prisma.user.findUnique.mockResolvedValue({ id: 'u2', status: 'deleted' });
    bodies.push(await service.forgotPassword(dto));
    prisma.user.findUnique.mockResolvedValue({ id: 'u3', status: 'active' });
    mail.send.mockResolvedValue({ ok: false, code: 'MAIL_UNAVAILABLE' });
    bodies.push(await service.forgotPassword(dto));
    prisma.user.findUnique.mockRejectedValue(new Error('db down'));
    bodies.push(await service.forgotPassword(dto));
    await flush();

    for (const body of bodies) expect(body).toEqual({ message: SAFE_MESSAGE });
    expect(links.issue).toHaveBeenCalledTimes(2);
  });

  it('AC-04: the handler resolves while lookup, link and mail are pending (never-resolving fakes)', async () => {
    prisma.user.findUnique.mockReturnValue(new Promise(() => undefined));
    await expect(service.forgotPassword(dto)).resolves.toEqual({ message: SAFE_MESSAGE });

    prisma.user.findUnique.mockResolvedValue({ id: 'u1', status: 'active' });
    mail.send.mockReturnValue(new Promise(() => undefined));
    await expect(service.forgotPassword(dto)).resolves.toEqual({ message: SAFE_MESSAGE });
  });

  it('AC-04: failures are logged without email or link token', async () => {
    mail.send.mockResolvedValue({ ok: false, code: 'MAIL_UNAVAILABLE' });
    await service.forgotPassword(dto);
    links.issue.mockRejectedValue(new Error('store down'));
    await service.forgotPassword(dto);
    await flush();

    const logged = JSON.stringify(logError.mock.calls);
    expect(logged).toContain('auth_mail_failed');
    expect(logged).not.toMatch(/user@example|tok_rec/i);
  });

  it('BR-11/AC-17: over the cap no link is generated (the existing valid link stays) and nothing is sent', async () => {
    links.checkMailCap.mockResolvedValue(false);

    await expect(service.forgotPassword(dto)).resolves.toEqual({ message: SAFE_MESSAGE });
    await flush();

    expect(links.issue).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('flag off keeps the Supabase reset email', async () => {
    ownMail = false;

    await service.forgotPassword(dto);

    expect(supabase.resetPasswordForEmail).toHaveBeenCalledWith(dto.email);
    expect(links.issue).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });
});

describe('PasswordService tells the owner that the password changed (ALY-321)', () => {
  const OWNER = { id: 'u1', email: 'owner@example.com', status: 'active' };
  let service: PasswordService;
  let supabase: Record<string, jest.Mock>;
  let findUnique: jest.Mock;
  let endAll: jest.Mock;
  let mail: { send: jest.Mock };
  let links: Record<string, jest.Mock>;
  let ownMail: string | undefined;

  beforeEach(() => {
    logError.mockClear();
    ownMail = undefined;
    supabase = {
      verifyPassword: jest.fn().mockResolvedValue(true),
      updateUserPassword: jest.fn().mockResolvedValue(true),
      isEmailConfirmed: jest.fn().mockResolvedValue(true),
    };
    findUnique = jest.fn().mockResolvedValue(OWNER);
    endAll = jest.fn().mockResolvedValue(undefined);
    mail = { send: jest.fn().mockResolvedValue({ ok: true }) };
    links = { peek: jest.fn().mockResolvedValue({ userId: 'u1' }), consume: jest.fn(), revokeOthers: jest.fn() };
    const config = { get: (k: string) => (k === 'AUTH_OWN_MAIL_ENABLED' ? ownMail : undefined) };
    service = new PasswordService(
      createMockI18nService() as never, supabase as never, { user: { findUnique } } as never, links as never, mail as never, config as never, { endAll } as never,
    );
    jest.spyOn(service as unknown as { isPendingSignup: () => Promise<boolean> }, 'isPendingSignup').mockResolvedValue(false);
  });

  const change = () => service.changePassword('u1', { currentPassword: 'old-pass-1', newPassword: 'new-pass-1' });
  const ways: [string, () => Promise<unknown>][] = [
    ['a change in the settings', change],
    ['a reset with a recovery link', () => service.resetPassword({ linkToken: 'tok_1', newPassword: 'new-pass-1' } as never)],
  ];

  it.each(ways)('AC-01, AC-02: after %s, once, with no secret', async (_name, act) => {
    await act();
    await flush();
    expect(mail.send).toHaveBeenCalledTimes(1);
    const sent = mail.send.mock.calls[0][0];
    expect(sent).toMatchObject({ to: OWNER.email, type: 'password_changed', subject: 'Your Allye password was changed' });
    expect(JSON.stringify(sent)).not.toMatch(/old-pass|new-pass|tok_1|legacy/);
  });

  it.each([
    ['a change in the settings', change, 'SESSION_END_FAILED'],
    ['a reset with a recovery link', ways[1][1], 'PASSWORD_UPDATE_FAILED'],
  ])('BR-03: after %s, also when the open sessions could not be ended', async (_name, act, code) => {
    endAll.mockRejectedValue(new Error('down'));
    await expect(act()).rejects.toMatchObject({ response: { code } });
    await flush();
    expect(mail.send).toHaveBeenCalledTimes(1);
  });

  it('AC-03: the answer never waits for the mail, and a failure is logged without the address', async () => {
    mail.send.mockReturnValue(new Promise(() => undefined));
    await expect(change()).resolves.toEqual({ message: 'Password changed successfully.' });

    mail.send.mockResolvedValueOnce({ ok: false, code: 'MAIL_UNAVAILABLE' }).mockRejectedValueOnce(new Error('owner@example.com refused'));
    await expect(change()).resolves.toEqual({ message: 'Password changed successfully.' });
    await expect(change()).resolves.toEqual({ message: 'Password changed successfully.' });
    await flush();
    const logged = JSON.stringify(logError.mock.calls);
    expect(logged.match(/"event":"auth_mail_failed","type":"password_changed"/g)).toHaveLength(2);
    expect(logged).not.toContain('owner@');
  });

  it('AC-04, AC-05: nothing after a wrong password, a bad link or a failed change, nor with own mail off', async () => {
    supabase.verifyPassword.mockResolvedValueOnce(false);
    await expect(change()).rejects.toBeDefined();
    links.peek.mockRejectedValueOnce(new Error('LINK_EXPIRED'));
    await expect(ways[1][1]()).rejects.toBeDefined();
    supabase.updateUserPassword.mockRejectedValueOnce(new Error('down'));
    await expect(change()).rejects.toBeDefined();
    ownMail = 'false';
    await change();
    await flush();
    expect(mail.send).not.toHaveBeenCalled();
  });
});
