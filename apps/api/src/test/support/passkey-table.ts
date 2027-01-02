import { randomUUID } from 'node:crypto';
import { Prisma, type Passkey } from '@prisma/client';

type Where = Partial<Record<keyof Passkey, unknown>>;

/** Turns passkeys on for the host app.example.test, and gives what puts the settings back. */
export function turnPasskeysOn(): () => void {
  const settings = { PASSKEY_RP_ID: 'app.example.test', FRONTEND_URL: 'https://app.example.test/hq' };
  const saved = Object.entries(settings).map(([name]) => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Test support: the table `passkeys` in memory, as the Prisma client shows it. `isDown` makes every call fail. */
export class PasskeyTable {
  readonly rows: Passkey[] = [];
  isDown = false;
  /** Calls so far, also those that write. */
  reads = 0;

  add(row: Partial<Passkey> & Pick<Passkey, 'user_id'>): Passkey {
    const full: Passkey = {
      id: randomUUID(), rp_id: 'app.example.test', credential_id: randomUUID(), public_key: new Uint8Array(1), counter: 0n, transports: [], device_type: 'singleDevice',
      backed_up: false, name: 'Laptop', created_at: new Date(), last_used_at: null, ...row,
    };
    this.rows.push(full);
    return full;
  }

  findMany = async ({ where }: { where: Where }) => this.matching(where).map((row) => ({ ...row }));
  findFirst = async ({ where }: { where: Where }) => (await this.findMany({ where }))[0] ?? null;
  findUnique = this.findFirst;
  count = async ({ where }: { where: Where }) => this.matching(where).length;
  create = async ({ data }: { data: Partial<Passkey> & Pick<Passkey, 'user_id'> }) => {
    this.reads += 1;
    if (this.isDown) throw new Error('the database is down');
    if (this.rows.some((row) => row.credential_id === data.credential_id)) {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
    }
    return { ...this.add(data) };
  };
  updateManyAndReturn = async ({ where, data }: { where: Where; data: Partial<Passkey> }) => this.matching(where).map((row) => ({ ...Object.assign(row, data) }));
  updateMany = async ({ where, data }: { where: Where; data: Partial<Passkey> }) => {
    const found = this.matching(where);
    for (const row of found) Object.assign(row, data);
    return { count: found.length };
  };
  deleteMany = async ({ where }: { where: Where }) => {
    const found = this.matching(where);
    for (const row of found) this.rows.splice(this.rows.indexOf(row), 1);
    return { count: found.length };
  };

  /** The number of passkeys as the Prisma client adds it to a person, when the query asks for it. */
  countOf(userId: string, select?: { _count?: { select: { passkeys: { where: Where } } } }) {
    return select?._count && { _count: { passkeys: this.matching({ ...select._count.select.passkeys.where, user_id: userId }).length } };
  }

  private matching(where: Where): Passkey[] {
    this.reads += 1;
    if (this.isDown) throw new Error('the database is down');
    return this.rows.filter((row) => (Object.keys(where) as Array<keyof Passkey>).every((column) => row[column] === where[column]));
  }
}
