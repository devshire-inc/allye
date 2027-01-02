import { Test } from '@nestjs/testing';
import { UnauthorizedException, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { SessionEndService } from '../../../../access/auth/session-end.service.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { JoinPassService } from '../../../../access/auth-bridge/join-pass.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { ChallengeService, type ChallengeSettings } from '../../../../access/challenge/challenge.service.js';
import { AccessController } from '../../../../access/gate/access.controller.js';
import { AccessLinkService } from '../../../../access/gate/access-link.service.js';
import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import type { SignupSettings } from '../../../../access/gate/gate.config.js';
import { OrphanGotrueCleanup } from '../../../../access/gate/orphan-gotrue.cleanup.js';
import { RedeemService } from '../../../../access/gate/redeem.service.js';
import { SignupGateService } from '../../../../access/gate/signup-gate.service.js';
import { SocialCompleteService } from '../../../../access/gate/social-complete.service.js';
import { CodeConfirmService } from '../../../../access/sign-in-code/code-confirm.service.js';
import { CodeMailService } from '../../../../access/sign-in-code/code-mail.service.js';
import { CodeSignInService } from '../../../../access/sign-in-code/code-sign-in.service.js';
import { KnownDeviceService } from '../../../../access/sign-in-code/known-device.service.js';
import { SignInCodeController } from '../../../../access/sign-in-code/sign-in-code.controller.js';
import { SignInCodeService } from '../../../../access/sign-in-code/sign-in-code.service.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { createMockUserWithTenant } from '../../../factories.js';
import { type FakeGoTrue, buildSessionHarness, fakeJwt, gotrueError } from '../auth-bridge/fake-gotrue.js';
import { accountTables, matches } from '../gate/signup.harness.js';

/** Test support: the sign-in with a code over HTTP, with real services and a loopback sign-in provider that keeps state. */
export interface ProviderAccount {
  id: string;
  email: string;
  confirmed: boolean;
  password?: string;
  factors: Array<{ id: string; factor_type: string; status: string }>;
  /** Access tokens that still work. */
  sessions: Set<string>;
}

export const TOTP = '246810';
const seconds = () => Math.floor(Date.now() / 1000);

export class StatefulProvider {
  readonly accounts = new Map<string, ProviderAccount>();
  private links = new Map<string, string>();
  private evidence = new Map<string, Array<{ method: string; timestamp: number }>>();
  private serial = 0;
  /** Steps that answer 500, by name. */
  readonly broken = new Set<'read' | 'delete' | 'create' | 'link' | 'verify' | 'factors' | 'logout'>();
  /** The provider gives a new account this id instead of the asked one. */
  createsAs?: string;
  /** The provider answers a one-time token with the session of this account. */
  answersWith?: string;

  constructor(readonly gotrue: FakeGoTrue) {
    const down = (step: Parameters<StatefulProvider['broken']['has']>[0]) => (this.broken.has(step) ? gotrueError(500, 'unexpected_failure', 'down') : null);
    const missing = gotrueError(404, 'user_not_found', 'User not found');
    gotrue
      .on('GET', '/admin/users/*', (req) => {
        const [, , , id, factors] = req.path.split('/');
        const account = this.accounts.get(id);
        if (factors) return down('factors') ?? { status: 200, body: account?.factors ?? [] };
        return down('read') ?? (account ? { status: 200, body: this.user(account) } : missing);
      })
      .on('DELETE', '/admin/users/*', (req) => {
        const failed = down('delete');
        if (failed) return failed;
        return this.accounts.delete(req.path.split('/')[3]) ? { status: 200, body: {} } : missing;
      })
      .on('GET', '/admin/users', () => ({ status: 200, body: { users: [...this.accounts.values()].map((account) => this.user(account)) } }))
      .on('POST', '/admin/users', ({ body }) => down('create') ?? { status: 200, body: this.user(this.add({ id: this.createsAs ?? body.id, email: body.email, confirmed: body.email_confirm, password: body.password })) })
      .on('POST', '/admin/generate_link', ({ body }) => {
        const failed = down('link');
        if (failed) return failed;
        // like the real one: an unknown address gets an account
        const account = [...this.accounts.values()].find((a) => a.email.toLowerCase() === body.email.toLowerCase()) ?? this.add({ id: `made-by-link-${this.serial}`, email: body.email, confirmed: false });
        const hashed = `hashed-${(this.serial += 1)}`;
        this.links.set(hashed, account.id);
        return { status: 200, body: { ...this.user(account), action_link: 'https://x.invalid', hashed_token: hashed, email_otp: '1', redirect_to: '', verification_type: 'magiclink' } };
      })
      .on('POST', '/verify', ({ body }) => {
        const failed = down('verify');
        if (failed) return failed;
        const account = this.accounts.get(this.answersWith ?? this.links.get(body.token_hash) ?? '');
        if (!account) return gotrueError(403, 'otp_expired', 'expired');
        this.links.delete(body.token_hash);
        account.confirmed = true;
        return { status: 200, body: this.session(account, 'aal1', [{ method: 'otp', timestamp: seconds() }]) };
      })
      .on('POST', '/logout', (req) => {
        const token = String(req.headers.authorization).replace('Bearer ', '');
        for (const account of this.accounts.values()) if (account.sessions.has(token)) account.sessions.clear();
        return down('logout') ?? { status: 204 };
      })
      .on('GET', '/user', (req) => {
        const token = String(req.headers.authorization).replace('Bearer ', '');
        const account = [...this.accounts.values()].find((a) => a.sessions.has(token));
        return account ? { status: 200, body: this.user(account) } : gotrueError(403, 'bad_jwt', 'invalid');
      })
      .on('POST', '/factors/*', (req) => {
        const [, , factorId, step] = req.path.split('/');
        if (step === 'challenge') return { status: 200, body: { id: 'challenge-1', type: 'totp', expires_at: seconds() + 60 } };
        const account = [...this.accounts.values()].find((a) => a.factors.some((f) => f.id === factorId));
        if (!account || req.body.code !== TOTP) return gotrueError(422, 'mfa_verification_failed', 'Invalid TOTP code entered');
        // like the real one: the second factor joins what the session already proved
        const before = this.evidence.get(String(req.headers.authorization).replace('Bearer ', '')) ?? [];
        return { status: 200, body: this.session(account, 'aal2', [{ method: 'totp', timestamp: seconds() }, ...before]) };
      });
  }

  add(input: { id: string; email: string; confirmed: boolean; password?: string; enrolled?: boolean }): ProviderAccount {
    const { enrolled, ...rest } = input;
    const account: ProviderAccount = { ...rest, factors: enrolled ? [{ id: `factor-${input.id}`, factor_type: 'totp', status: 'verified' }] : [], sessions: new Set() };
    this.accounts.set(input.id, account);
    return account;
  }

  session(account: ProviderAccount, aal: string, amr: Array<{ method: string; timestamp: number }>) {
    const access_token = fakeJwt({ sub: account.id, email: account.email, aal, amr, exp: seconds() + 3600, n: (this.serial += 1) });
    account.sessions.add(access_token);
    this.evidence.set(access_token, amr);
    return { access_token, refresh_token: `refresh-${this.serial}`, expires_in: 3600, expires_at: seconds() + 3600, token_type: 'bearer', user: this.user(account) };
  }

  private user(account: ProviderAccount) {
    return {
      id: account.id, email: account.email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z',
      ...(account.confirmed && { email_confirmed_at: '2026-01-01T00:00:00Z' }),
    };
  }
}

export interface LocalUser {
  id: string;
  email: string;
  status: string;
  /** Meets the local conditions of a signup that waits for its first confirmation. */
  pendingSignup?: boolean;
  mfaRequired?: boolean;
  noOrganization?: boolean;
  /** A second organization of the person, newer than the one of the sign-in. */
  alsoIn?: { status: string; mfa_required: boolean };
  sessions_valid_from?: Date | null;
}

interface Where {
  id?: string;
  email?: string | { equals: string };
  status?: unknown;
  tenant_users?: object;
}

export async function buildCodeFlow(gotrue: FakeGoTrue, options: { legacy?: boolean; challenge?: ChallengeSettings; signup?: SignupSettings } = {}) {
  const provider = new StatefulProvider(gotrue);
  const h = buildSessionHarness(gotrue, { ownMail: true, legacy: options.legacy ?? false });
  const users: LocalUser[] = [];
  const full = (user: LocalUser | undefined) => {
    if (!user) return null;
    const row = createMockUserWithTenant({ id: user.id, email: user.email, name: 'Ana', status: user.status, sessions_valid_from: user.sessions_valid_from ?? null });
    if (user.noOrganization) row.tenant_users = [];
    for (const membership of row.tenant_users) membership.tenant.mfa_required = user.mfaRequired ?? false;
    if (user.alsoIn) row.tenant_users.push({ ...row.tenant_users[0], id: 'other-membership', tenant_id: 'other-organization', tenant: { ...row.tenant_users[0].tenant, id: 'other-organization', ...user.alsoIn } });
    return row;
  };
  const byWhere = (where: Where) => users.find((u) => (where.id === undefined || u.id === where.id) && (where.email === undefined || matches(u, { email: where.email })) && (typeof where.status !== 'string' || u.status === where.status) && (!where.tenant_users || u.pendingSignup));
  Object.assign(h.prisma.user, {
    findFirst: jest.fn(async ({ where }: { where: Where }) => full(byWhere(where))),
    findUnique: jest.fn(async ({ where, select }: { where: Where; select?: object }) => {
      const row = full(byWhere(where));
      return row && { ...row, ...h.prisma.passkey.countOf(row.id, select) };
    }),
    findMany: jest.fn(async ({ where, take }: { where: { email: { equals: string } }; take: number }) => users.filter((u) => u.status !== 'deleted' && u.email.toLowerCase() === where.email.equals.replace(/\\(.)/g, '$1').toLowerCase()).slice(0, take)),
    updateMany: jest.fn(async ({ where, data }: { where: Where; data: Partial<LocalUser> }) => {
      const user = byWhere(where);
      if (user) Object.assign(user, data);
      return { count: user ? 1 : 0 };
    }),
  });
  const mails: Array<{ to: string; subject: string; text: string; type: string }> = [];
  const mail = { send: jest.fn(async (message: (typeof mails)[number]): Promise<{ ok: boolean; code?: string }> => (mails.push(message), { ok: true })) };
  const prisma = h.prisma as never;
  const devices = new KnownDeviceService(h.store as never, prisma);
  const config = { get: () => undefined } as never;
  const codes = new SignInCodeService(h.store as never, prisma, config, devices, new ChallengeService(options.challenge ?? null));
  const codeMail = new CodeMailService(codes, mail as never);
  const links = new LinkService(h.store as never);
  Object.assign(h.authentication, { joinPasses: new JoinPassService(h.store as never, links) });
  const none = undefined as never;
  const { $transaction, client, made } = accountTables(users);
  Object.assign(h.prisma, { $transaction, $queryRaw: client.$queryRaw });
  const waitlist = new WaitlistRepository(prisma);
  const people = new UsersRepository(prisma);
  const terms = new TermsService({ insertMany: async () => undefined } as never);
  const gate = new SignupGateService(options.signup ?? { open: false, limits: null }, waitlist, DisposableDomains.fromList(['mailinator.com']), h.store as never, terms);
  const redeem = new RedeemService(prisma, waitlist, none, none, terms, none, people, none);
  const finish = new SocialCompleteService(prisma, gate, h.store as never, terms, h.supabase, people, redeem, new OrphanGotrueCleanup(people, h.supabase), h.authentication);
  const signIn = new CodeSignInService(codes, codeMail, h.store as never, links, prisma, h.supabase, h.authentication, gate);
  const confirmation = new CodeConfirmService(codes, codeMail, prisma, h.authentication);
  /** Who calls the routes of a signed-in person, as AuthGuard puts it on the request. */
  const session: { user?: Record<string, unknown> } = {};
  const ended: string[] = [];
  const audit: Array<{ action: string; user_id: string }> = [];
  Object.assign(h.prisma, {
    authPat: { deleteMany: jest.fn(async ({ where }: { where: { user_id: string } }) => (ended.push(`tokens of ${where.user_id}`), { count: 1 })) },
    auditLog: { create: jest.fn(async ({ data }: { data: (typeof audit)[number] }) => audit.push(data)) },
  });
  const grants = { listActiveGrantIdsForUser: jest.fn(async () => ['grant-1']), revoke: jest.fn(async (id: string) => ended.push(id)) };
  const push = { deleteAllForUser: jest.fn(async (userId: string) => void ended.push(`push of ${userId}`)) };
  const sessionEnd = new SessionEndService(prisma, h.supabase, grants as never, push);
  const passwords = new PasswordService(none, none, none, none, none, none, sessionEnd);
  const auth = new AuthService(none, none, h.supabase, prisma, none, h.authentication, passwords, none, none);
  const module = await Test.createTestingModule({
    controllers: [SignInCodeController, AuthController, AccessController],
    providers: [
      { provide: CodeSignInService, useValue: signIn },
      { provide: KnownDeviceService, useValue: devices },
      { provide: CodeConfirmService, useValue: confirmation },
      { provide: AuthService, useValue: auth },
      { provide: SocialCompleteService, useValue: finish },
      { provide: RedeemService, useValue: redeem },
      { provide: AccessLinkService, useValue: {} },
    ],
  })
    .overrideGuard(AuthGuard).useValue({
      canActivate: (context: ExecutionContext) => {
        if (!session.user) throw new UnauthorizedException();
        context.switchToHttp().getRequest().user = session.user;
        return true;
      },
    })
    .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
    .compile();
  const app: INestApplication = module.createNestApplication();
  app.useGlobalPipes(createValidationPipe());
  await app.init();
  const jwt = (h.authentication as unknown as { jwtService: { sign: jest.Mock } }).jwtService;
  return { ...h, app, provider, users, mails, mail, codes, devices, links, signIn, jwt, session, ended, audit, made };
}
export type CodeFlow = Awaited<ReturnType<typeof buildCodeFlow>>;

export const codeIn = (mail: { text: string } | undefined) => /^(\d{8}) is your code/m.exec(mail?.text ?? '')?.[1] as string;

/** A promise that stays open until the test releases it. */
export function held<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}
