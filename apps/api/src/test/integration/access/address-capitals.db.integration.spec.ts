import { randomUUID } from 'node:crypto';
import type { SignupDto } from '../../../access/auth/dto/signup.dto.js';
import { SignupService } from '../../../access/auth/signup.service.js';
import { createAccountInTx, type CreateAccountDeps } from '../../../access/gate/create-account.tx.js';
import { WaitlistRepository } from '../../../access/waitlist/waitlist.repository.js';
import { CURRENT_TERMS_VERSIONS } from '../../../config/terms-versions.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { TermsRepository } from '../../../modules/terms/infrastructure/terms.repository.js';
import { TermsService } from '../../../modules/terms/terms.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { UsersService } from '../../../modules/users/users.service.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-94 D-11: an address typed with other capitals is the same address, for a live and for a removed person, on real
 * PostgreSQL. Public signup is closed (ALY-237), so its two private paths are called directly; each case stops at the
 * first call that would create something at the provider.
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access/address-capitals"
 */
// ciOnly
describeDb('an address in other capitals is the same one (ALY-94)', () => {
  const prisma = new PrismaService();
  const users = new UsersRepository(prisma);
  const userIds: string[] = [];

  async function person(status: 'active' | 'deleted') {
    const id = randomUUID();
    const email = `capitals-${id}@example.invalid`;
    await prisma.user.create({ data: { id, email, name: 'Person', type: 'enterprise', status } });
    userIds.push(id);
    return { id, email, typed: email.replace('capitals', 'CaPitals').replace('example', 'Example') };
  }
  const row = (id: string) => prisma.user.findUniqueOrThrow({ where: { id }, select: { email: true, status: true } });

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.plan.upsert({ where: { name: 'Free' }, update: { is_active: true }, create: { name: 'Free', type: 'free' } });
  }, 60_000);

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  }, 60_000);

  describe('sign-up', () => {
    const reachedTheProvider = new Error('reached the provider');
    const supabase = { createLinkTarget: jest.fn(), createUser: jest.fn(), isEmailConfirmed: jest.fn() };
    const service = new SignupService(
      { translate: async (key: string) => key } as never,
      {} as never,
      new UsersService(users, ...([] as unknown[] as [never, never, never, never, never, never, never, never, never])),
      {} as never,
      supabase as never,
      {} as never,
      prisma,
      {} as never,
      {} as never,
      {} as never,
    );
    type Paths = Record<'signupOwnMail' | 'signupSupabaseMail', (dto: SignupDto) => Promise<unknown>>;
    const signUp = (path: keyof Paths, email: string) =>
      (service as unknown as Paths)[path]({ email, password: 'Some-Passw0rd', name: 'Person' } as SignupDto).catch((e: Error) => e.message);

    beforeEach(() => {
      jest.resetAllMocks();
      supabase.createLinkTarget.mockRejectedValue(reachedTheProvider);
      supabase.createUser.mockRejectedValue(reachedTheProvider);
    });

    it('with the provider mail, the address of a live person is taken', async () => {
      const live = await person('active');

      expect(await signUp('signupSupabaseMail', live.typed)).toBe('users.email_already_exists');

      expect(supabase.createUser).not.toHaveBeenCalled();
      expect(await row(live.id)).toEqual({ email: live.email, status: 'active' });
    });

    it.each(['signupSupabaseMail', 'signupOwnMail'] as const)('%s: the row of a removed person is anonymized first', async (path) => {
      const gone = await person('deleted');

      await signUp(path, gone.typed);

      expect((await row(gone.id)).email).toBe(`deleted-${gone.id}@deleted.invalid`);
      expect(supabase.createUser.mock.calls.length + supabase.createLinkTarget.mock.calls.length).toBe(1);
    });
  });

  describe('the access link', () => {
    class Undo extends Error {}
    const deps: CreateAccountDeps = { users, waitlist: new WaitlistRepository(prisma), terms: new TermsService(new TermsRepository(prisma)) };
    /** Runs the account transaction, lets `check` look at its rows, then rolls everything back. */
    const account = async (email: string, check: (userId: string, tx: Parameters<typeof createAccountInTx>[1]) => Promise<void>) => {
      const userId = randomUUID();
      await prisma
        .$transaction(async (tx) => {
          await createAccountInTx(deps, tx, { email, name: 'New', userId, terms: CURRENT_TERMS_VERSIONS });
          await check(userId, tx);
          throw new Undo();
        })
        .catch((error) => {
          if (!(error instanceof Undo)) throw error;
        });
    };

    it('the address of a live person creates nothing', async () => {
      const live = await person('active');

      await expect(account(live.typed, async () => undefined)).rejects.toMatchObject({ status: 409 });

      expect(await row(live.id)).toEqual({ email: live.email, status: 'active' });
    });

    it('the row of a removed person is anonymized and a new account is made', async () => {
      const gone = await person('deleted');
      let seen: unknown;

      await account(gone.typed, async (userId, tx) => {
        seen = {
          old: (await tx.user.findUniqueOrThrow({ where: { id: gone.id } })).email,
          fresh: (await tx.user.findUniqueOrThrow({ where: { id: userId } })).status,
        };
      });

      expect(seen).toEqual({ old: `deleted-${gone.id}@deleted.invalid`, fresh: 'active' });
    });
  });
});
