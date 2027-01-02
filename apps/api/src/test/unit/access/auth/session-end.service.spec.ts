import { SessionEndService } from '../../../../access/auth/session-end.service.js';
import { PasskeyTable, turnPasskeysOn } from '../../../support/passkey-table.js';
import { AuditAction } from '../../../../modules/audit/types/audit.types.js';

/** A failed step is never reported as success (AC-08), and what is made meanwhile goes too. */
describe('SessionEndService.endAll', () => {
  function build() {
    const calls: string[] = [];
    const step = <T>(name: string, value: T) => jest.fn(async () => { calls.push(name); return value; });
    const prisma = {
      user: { updateMany: step('stamp', { count: 1 }) },
      authPat: { deleteMany: step('tokens', { count: 1 }) },
      auditLog: { create: step('audit', {}) },
    };
    const supabase = { revokeAllSessions: step('provider', undefined) };
    const grants = { listActiveGrantIdsForUser: step('grants', ['grant-1']), revoke: step('revoke', undefined) };
    const run = () => new SessionEndService(prisma as never, supabase as never, grants as never).endAll('user-1', AuditAction.PASSWORD_CHANGE);
    return { calls, prisma, grants, run };
  }

  it('ends access tokens and grants before and again after the provider sessions', async () => {
    const h = build();

    await h.run();

    expect(h.calls).toEqual(['stamp', 'tokens', 'grants', 'revoke', 'provider', 'tokens', 'grants', 'revoke', 'audit']);
  });

  it.each([AuditAction.SESSIONS_END_ALL, AuditAction.PASSWORD_CHANGE, AuditAction.PASSWORD_RESET] as const)('%s keeps the passkeys (ALY-404 BR-10, AC-14)', async (cause) => {
    const restore = turnPasskeysOn();
    const passkey = new PasskeyTable();
    passkey.add({ user_id: 'user-1' });
    const h = build();

    await new SessionEndService({ ...h.prisma, passkey } as never, { revokeAllSessions: jest.fn() } as never, h.grants as never).endAll('user-1', cause);

    expect(h.calls).toContain('audit');
    expect(passkey.rows).toHaveLength(1);
    restore();
  });

  it('fails, having done nothing else, when the time stamp cannot be written', async () => {
    const h = build();
    h.prisma.user.updateMany.mockRejectedValue(new Error('down'));

    await expect(h.run()).rejects.toThrow('down');
    expect(h.calls).toEqual([]);
  });

  it.each(['tokens', 'grants'] as const)('fails when the %s step fails, after the time stamp', async (broken) => {
    const h = build();
    (broken === 'tokens' ? h.prisma.authPat.deleteMany : h.grants.revoke).mockRejectedValue(new Error('down'));

    await expect(h.run()).rejects.toThrow('down');
    expect(h.calls[0]).toBe('stamp');
    expect(h.calls).not.toContain('audit');
  });
});
