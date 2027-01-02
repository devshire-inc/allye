import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import type { SignupSettings } from '../../../../access/gate/gate.config.js';
import { OrphanGotrueCleanup } from '../../../../access/gate/orphan-gotrue.cleanup.js';
import { RedeemService } from '../../../../access/gate/redeem.service.js';
import { SignupGateService } from '../../../../access/gate/signup-gate.service.js';
import { mailboxKey } from '../../../../access/sign-in-code/code-address.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { MemoryBridgeStore } from '../auth-bridge/fake-gotrue.js';

/** Test support: the sign-up gate and the account creation with real services on tables in memory. */
export interface Person {
  id: string;
  email: string;
  status: string;
}

export const LIMITS = { address: 3, network: 5, domain: 4, total: 100 };
export const OPEN: SignupSettings = { open: true, limits: LIMITS };
export const IP = '203.0.113.7';

type EmailFilter = string | { equals: string };
interface PersonWhere {
  id?: string;
  email?: EmailFilter;
  status?: string | { not: string };
}

export function matches(person: Person, where: PersonWhere): boolean {
  if (where.id !== undefined && person.id !== where.id) return false;
  if (typeof where.email === 'string' && person.email !== where.email) return false;
  if (typeof where.email === 'object' && person.email.toLowerCase() !== where.email.equals.replace(/\\(.)/g, '$1').toLowerCase()) return false;
  if (typeof where.status === 'string') return person.status === where.status;
  return !where.status || person.status !== where.status.not;
}

/** The tables createAccountTx writes. A failed transaction takes its rows and counts back; only one runs at a time, like under the lock. */
export function accountTables(people: Person[]) {
  const made: Record<string, Array<Record<string, unknown>>> = {};
  /** Set to make the next write of this table fail. */
  const broken = new Set<string>();
  const table = (name: string) => ({
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (broken.has(name)) throw new Error(`${name} is broken`);
      const row = { id: `${name}-${(made[name] ??= []).length + 1}`, ...data };
      made[name].push(row);
      if (name === 'user') people.push(row as unknown as Person);
      return row;
    }),
    createMany: jest.fn(async () => ({ count: 1 })),
    findFirst: jest.fn(async ({ where }: { where: PersonWhere }) => (name === 'user' ? (people.find((p) => matches(p, where)) ?? null) : { id: `${name}-1`, trial_days: 0 })),
  });
  const client = {
    user: table('user'),
    ...Object.fromEntries(['plan', 'tenant', 'team', 'accessGroup', 'accessGroupPermission', 'tenantUser', 'teamMember', 'tenantUserAccessGroup', 'subscription'].map((name) => [name, table(name)])),
    $executeRaw: jest.fn(async () => 1),
    /** Only the search for another spelling of a mailbox; its SQL is proven on PostgreSQL. */
    $queryRaw: jest.fn(async (_sql: unknown, domains: string[], _rule: unknown, local: string) =>
      people.filter((p) => p.status !== 'deleted' && domains.some((domain) => mailboxKey(p.email) === mailboxKey(`${local}@${domain}`))),
    ),
  };
  let last: Promise<unknown> = Promise.resolve();
  const $transaction = jest.fn((run: (tx: unknown) => Promise<unknown>) => {
    const next = last.then(async () => {
      const undo: Array<() => void> = [];
      const before = { people: [...people], made: Object.fromEntries(Object.entries(made).map(([name, rows]) => [name, [...rows]])) };
      try {
        return await run({ ...client, undo });
      } catch (error) {
        undo.reverse().forEach((step) => step());
        people.splice(0, people.length, ...before.people);
        for (const name of Object.keys(made)) made[name] = before.made[name] ?? [];
        throw error;
      }
    });
    last = next.catch(() => undefined);
    return next;
  });
  return { client, made, broken, $transaction };
}

export function buildSignup(options: { settings?: SignupSettings; people?: Person[]; disposable?: string[] } = {}) {
  const people = options.people ?? [];
  const tables = accountTables(people);
  const prisma = { ...tables.client, $transaction: tables.$transaction };
  const store = new MemoryBridgeStore();
  const repository = new WaitlistRepository(prisma as never);
  const accepted: unknown[][] = [];
  const terms = new TermsService({ insertMany: async (...args: unknown[]) => void accepted.push(args) } as never);
  const users = new UsersRepository(prisma as never);
  const gateWith = (settings: SignupSettings) => new SignupGateService(settings, repository, DisposableDomains.fromList(options.disposable ?? ['mailinator.com']), store as never, terms);
  const gate = gateWith(options.settings ?? OPEN);
  /** id -> address */
  const providerUsers = new Map<string, string>();
  const provider = { users: providerUsers, deleteAuthUser: jest.fn(async (id: string) => (providerUsers.delete(id) ? 'deleted' : 'not_found')) };
  const cleanup = new OrphanGotrueCleanup(users, provider as never);
  const none = undefined as never;
  const redeem = new RedeemService(prisma as never, repository, none, none, terms, none, users, none);
  return { people, tables, prisma, store, repository, terms, accepted, users, gate, gateWith, provider, cleanup, redeem };
}
export type Signup = ReturnType<typeof buildSignup>;

/** A promise's refusal as [status, code]; fails when it is fulfilled. */
export async function refusal(promise: Promise<unknown>): Promise<[number, string]> {
  const error = await promise.then(
    () => undefined,
    (reason: { getStatus?: () => number; getResponse?: () => { code: string } }) => reason,
  );
  if (!error?.getStatus || !error.getResponse) throw error ?? new Error('it was not refused');
  return [error.getStatus(), error.getResponse().code];
}
