import { canProveSecondStep, hasPasskey, mustKeepAuthenticator, mustSignInWithPasskey, readPasskeyDuty, requiredSecondStep } from '../../../../access/permissions/second-step.js';
import { PasskeyTable, turnPasskeysOn } from '../../../support/passkey-table.js';

const ANA = 'ana';
const membership = (mfa_required: boolean, status = 'active', organization = 'active') => ({ status, tenant: { status: organization, mfa_required } });
type Membership = ReturnType<typeof membership>;

describe('the second step with passkeys (ALY-404 D-06, BR-01, BR-06, BR-07, AC-17, NFR-02)', () => {
  let table: PasskeyTable;
  let memberships: Membership[];
  let reads: number;
  let restore: () => void;
  const db = {
    get passkey() {
      return table;
    },
    user: {
      findUnique: async ({ where, select }: { where: { id: string }; select: object }) => {
        reads += 1;
        return { ...table.countOf(where.id, select), tenant_users: memberships.filter(({ status }) => status === 'active') };
      },
    },
    tenantUser: {
      count: async () => {
        reads += 1;
        return memberships.filter(({ status, tenant }) => status === 'active' && tenant.mfa_required).length;
      },
    },
  } as never;

  beforeEach(() => {
    restore = turnPasskeysOn();
    table = new PasskeyTable();
    memberships = [membership(false)];
    reads = 0;
  });
  afterEach(() => restore());

  const authenticator = (has: boolean) => jest.fn(async () => has);

  // T: authenticator app, P: passkey, R: an available organization requires two steps
  it.each([
    { T: false, P: false, R: false, can: false, must: null, signIn: false, keep: false },
    { T: false, P: false, R: true, can: false, must: null, signIn: false, keep: true },
    { T: false, P: true, R: false, can: true, must: null, signIn: false, keep: false },
    { T: false, P: true, R: true, can: true, must: 'passkey', signIn: true, keep: false },
    { T: true, P: false, R: false, can: true, must: 'authenticator', signIn: false, keep: false },
    { T: true, P: false, R: true, can: true, must: 'authenticator', signIn: false, keep: true },
    { T: true, P: true, R: false, can: true, must: 'authenticator', signIn: false, keep: false },
    { T: true, P: true, R: true, can: true, must: 'passkey', signIn: true, keep: false },
  ])('T=$T P=$P R=$R', async ({ T, P, R, can, must, signIn, keep }) => {
    if (P) table.add({ user_id: ANA });
    memberships = [membership(false), membership(R)];
    expect(await canProveSecondStep(db, ANA, authenticator(T))).toBe(can);
    expect(await requiredSecondStep(db, ANA, authenticator(T))).toBe(must);
    expect(await mustSignInWithPasskey(db, { id: ANA, tenant_users: memberships })).toBe(signIn);
    expect(await mustKeepAuthenticator(db, ANA)).toBe(keep);
    expect(await readPasskeyDuty(db, ANA)).toEqual({ passkeys: P ? 1 : 0, isRequired: P && R });
  });

  it('only an active membership of an available organization makes the duty', async () => {
    table.add({ user_id: ANA });
    for (const other of [membership(true, 'suspended'), membership(true, 'invited'), membership(true, 'active', 'cancelled'), membership(true, 'active', 'suspended')]) {
      memberships = [membership(false), other];
      expect(await requiredSecondStep(db, ANA, authenticator(false))).toBeNull();
      expect(await mustSignInWithPasskey(db, { id: ANA, tenant_users: memberships })).toBe(false);
    }
  });

  it('a passkey of another host or person does not count', async () => {
    memberships = [membership(true)];
    table.add({ user_id: ANA, rp_id: 'beta.example.test' });
    table.add({ user_id: 'ben' });
    expect(await hasPasskey(db, ANA)).toBe(false);
    expect(await readPasskeyDuty(db, ANA)).toEqual({ passkeys: 0, isRequired: false });
    expect(await mustKeepAuthenticator(db, ANA)).toBe(true);
  });

  it('asks the sign-in provider only when no passkey answers, and passes its failure on', async () => {
    const down = jest.fn(async () => Promise.reject(new Error('provider down')));
    await expect(canProveSecondStep(db, ANA, down)).rejects.toThrow('provider down');
    await expect(requiredSecondStep(db, ANA, down)).rejects.toThrow('provider down');
    down.mockClear();
    table.add({ user_id: ANA });
    memberships = [membership(true)];
    expect([await canProveSecondStep(db, ANA, down), await requiredSecondStep(db, ANA, down)]).toEqual([true, 'passkey']);
    expect(down).not.toHaveBeenCalled();
  });

  it('a database that is down is never "no passkey"', async () => {
    table.isDown = true;
    await expect(hasPasskey(db, ANA)).rejects.toThrow();
    await expect(canProveSecondStep(db, ANA, authenticator(false))).rejects.toThrow();
    await expect(readPasskeyDuty(db, ANA)).rejects.toThrow();
  });

  it('without the setting no passkey counts and nothing is read', async () => {
    restore();
    table.add({ user_id: ANA });
    memberships = [membership(true)];
    expect(await canProveSecondStep(db, ANA, authenticator(false))).toBe(false);
    expect(await requiredSecondStep(db, ANA, authenticator(false))).toBeNull();
    expect(await requiredSecondStep(db, ANA, authenticator(true))).toBe('authenticator');
    expect(await mustSignInWithPasskey(db, { id: ANA, tenant_users: memberships })).toBe(false);
    expect(await mustKeepAuthenticator(db, ANA)).toBe(false);
    expect(await readPasskeyDuty(db, ANA)).toEqual({ passkeys: 0, isRequired: false });
    expect([table.reads, reads]).toEqual([0, 0]);
  });
});
