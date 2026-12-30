import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { AccessGroupsController } from '../../../../../access/permissions/access-groups/access-groups.controller.js';
import { AccessGroupsService } from '../../../../../access/permissions/access-groups/access-groups.service.js';
import { AccessGroupsRepository } from '../../../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';
import { UsersController } from '../../../../../modules/users/users.controller.js';
import { UsersService } from '../../../../../modules/users/users.service.js';
import { shownStatus, UsersRepository } from '../../../../../modules/users/infrastructure/users.repository.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';
import { createMockI18nService } from '../../../../mocks.js';
import { fakePrisma, type Member } from './permission-holders.fake.js';

jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});

const MANAGE = 'access_management:manage';
const GROUPS = { 'g-admin': [MANAGE, 'skills:select'], 'g-second': [MANAGE], 'g-basic': ['skills:select'] };
const ALICE: Member = { id: 'alice', group: 'g-admin' };
const BOB: Member = { id: 'bob', group: 'g-basic' };
/** Invited only: not an active holder (D-05). */
const CAROL: Member = { id: 'carol', group: 'g-second', userStatus: 'invited' };
const DANA: Member = { id: 'dana', group: 'g-second' };

function world(members: Member[], groupRights: Record<string, string[]> = GROUPS, foreign: string[] = []) {
  const db = fakePrisma(groupRights, members, foreign);
  const i18n = createMockI18nService() as any;
  const groupsService = new AccessGroupsService(new AccessGroupsRepository(db.prisma), i18n);
  const supabase = { deleteUser: jest.fn() };
  const oauth = { listActiveGrantIdsForUser: jest.fn().mockResolvedValue(['grant-1']), revoke: jest.fn() };
  const usersRepository = new UsersRepository(db.prisma);
  // The pre-reads of the route are not part of the rule: answered here from the stored rows, outside the fake's log.
  const personOf = (id: string) => {
    const { users, tenantUsers } = db.stored();
    return {
      id,
      status: users.find((u) => u.id === id)?.status ?? 'active',
      tenant_users: tenantUsers.filter((t) => t.user_id === id).map(({ status }) => ({ status })),
    };
  };
  jest.spyOn(usersRepository, 'getByTenant').mockImplementation(async (_tenant, id) => {
    const person = personOf(id);
    return { id, status: shownStatus(person.status, person.tenant_users) } as never;
  });
  // the removal reads the account as usable here; the reactivation reads the membership rows
  jest.spyOn(usersRepository, 'getByTenantAnyStatus').mockImplementation(async (_tenant, id) => ({ ...personOf(id), status: 'active' }) as never);
  const usersService = new UsersService(
    usersRepository, i18n, groupsService, supabase as never, oauth as never,
    {} as never, {} as never, {} as never, {} as never,
    { assertRoom: async () => undefined } as never,
  );
  const groups = new AccessGroupsController(groupsService, i18n);
  const users = new UsersController(usersService, i18n, groupsService);
  return { db, supabase, oauth, groups, users, usersRepository, groupsService };
}

type World = ReturnType<typeof world>;
const req = { user: { userId: 'caller', tenantId: 'tenant-1', permissions: [MANAGE, 'skills:select'] } };

/** The six routes that change groups or remove people, each with a change that takes manage away from alice. */
const routes: Array<[string, (w: World) => Promise<unknown>]> = [
  ['PATCH /access-groups/:id', (w) => w.groups.update('g-admin', { name: 'New', is_default: true, permissions: ['skills:select'] }, req, 'en-US')],
  ['PATCH /access-groups/:id/permissions/:permissionId', (w) => w.groups.updatePermission('g-admin', `g-admin/${MANAGE}`, { isGranted: false }, req, 'en-US')],
  ['PATCH /users/:id/access-group', (w) => w.users.updateAccessGroup('alice', { accessGroupId: 'g-basic' }, req, 'en-US')],
  ['POST /access-groups/:id/users', (w) => w.groups.addUserToGroup('g-basic', { userId: 'alice' }, req, 'en-US')],
  ['PATCH /access-groups/:id/users/:userId', (w) => w.groups.changeUserGroup('g-admin', 'alice', { newGroupId: 'g-basic' }, req, 'en-US')],
  ['DELETE /users/:id', (w) => w.users.delete('alice', req, 'en-US')],
];

const refusal = async (change: Promise<unknown>): Promise<any> => change.then(() => undefined, (e) => e);

describe.each(routes)('%s never takes a right away for good (ALY-300 BR-04)', (route, change) => {
  it('answers 409 with the lost rights and writes nothing (AC-07, AC-08)', async () => {
    // Carol holds manage too, but was only invited.
    const w = world([ALICE, BOB, CAROL]);
    const before = w.db.stored();

    const error: any = await change(w).then(() => undefined, (e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toEqual({
      code: 'access_groups.last_permission_holder',
      message: `access_groups.last_permission_holder: ${MANAGE}`,
      details: { permissions: [MANAGE] },
    });
    expect(w.db.stored()).toEqual(before);
    expect(w.supabase.deleteUser).not.toHaveBeenCalled();
    expect(w.oauth.listActiveGrantIdsForUser).not.toHaveBeenCalled();
    expect(w.oauth.revoke).not.toHaveBeenCalled();
  });

  it('succeeds when another active person still holds the right (AC-09)', async () => {
    const w = world([ALICE, BOB, DANA]);
    const before = w.db.stored();

    await change(w);

    expect(w.db.stored()).not.toEqual(before);
  });

  it('succeeds when nobody held the right before (AC-09)', async () => {
    // Only the person or group being changed could hold it, and that person is not active here.
    const w = world([{ ...ALICE, tenantStatus: 'invited' }, BOB, CAROL]);

    await expect(change(w)).resolves.toBeDefined();
  });

  it('locks the tenant before the first read and keeps reads and writes in that transaction (AC-10, D-06)', async () => {
    const w = world([ALICE, BOB, DANA]);

    await change(w);

    // Adding to a group first reads whether the person has one at all (AC-13); that read is not about holders.
    const inTx = w.db.log.filter((entry) => entry.startsWith('tx:') && entry !== 'tx:tenantUserAccessGroup.findFirst');
    const lock = inTx.indexOf('tx:lock permission-holders:tenant-1');
    // The removal keeps its user row lock first.
    expect(inTx.slice(0, lock).every((entry) => entry === 'tx:user-row-lock')).toBe(true);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(inTx[lock + 1]).toBe('tx:accessGroupPermission.findMany');
    expect(inTx[inTx.length - 1]).toBe('tx:accessGroupPermission.findMany');
    const rootWrites = w.db.log.filter((e) => /^root:.*\.(create|createMany|update|updateMany|delete|deleteMany)$/.test(e));
    expect(rootWrites).toEqual([]);
  });

  it.each(['inactive', 'suspended'])('a %s admin does not make up for the last active one (AC-07, D-10)', async (userStatus) => {
    const w = world([ALICE, BOB, { ...DANA, userStatus }]);
    const before = w.db.stored();

    const error = await refusal(change(w));

    expect(error?.getResponse().details).toEqual({ permissions: [MANAGE] });
    expect(w.db.stored()).toEqual(before);
  });

  it.each(['inactive', 'suspended'])('the last holder, %s, cannot be removed, moved or stripped (AC-07, AC-08, D-10)', async (userStatus) => {
    const w = world([{ ...ALICE, userStatus }, BOB]);
    const before = w.db.stored();

    const error = await refusal(change(w));

    expect(error?.getStatus()).toBe(409);
    expect(error.getResponse().details).toEqual({ permissions: [MANAGE] });
    expect(w.db.stored()).toEqual(before);
  });

  it.each(['inactive', 'active'])('accepts the change to a deactivated holder while an %s one keeps the right', async (userStatus) => {
    const w = world([{ ...ALICE, userStatus: 'inactive' }, BOB, { ...DANA, userStatus }]);

    await expect(change(w)).resolves.toBeDefined();
  });

  it('the last holder, deactivated by the membership, cannot be removed, moved or stripped (ALY-305 AC-12)', async () => {
    const w = world([{ ...ALICE, tenantStatus: 'suspended' }, BOB]);
    const before = w.db.stored();

    const error = await refusal(change(w));

    expect(error?.getStatus()).toBe(409);
    expect(w.db.stored()).toEqual(before);
  });

  it('a holder deactivated by the membership does not make up for the last active one (ALY-305 AC-12)', async () => {
    const w = world([ALICE, BOB, { ...DANA, tenantStatus: 'suspended' }]);
    const before = w.db.stored();

    const error = await refusal(change(w));

    expect(error?.getResponse().details).toEqual({ permissions: [MANAGE] });
    expect(w.db.stored()).toEqual(before);
  });

  it.each(['invited', 'deleted'])('a deactivated membership of an %s account is no holder (ALY-305 D-08)', async (userStatus) => {
    const w = world([{ ...ALICE, userStatus, tenantStatus: 'suspended' }, BOB]);

    await expect(change(w)).resolves.toBeDefined();
  });

  it('a deleted person never counts as a holder (D-05)', async () => {
    const w = world([{ ...ALICE, userStatus: 'deleted' }, BOB]);

    await expect(change(w)).resolves.toBeDefined();
  });
});

const UPDATE = 'access_management:update';
const STATUS_GROUPS = { 'g-admin': [UPDATE, 'skills:select'], 'g-second': [UPDATE], 'g-basic': ['projects:select'] };
const setStatus = (w: World, id: string, status: string, as = req) => w.users.updateStatus(id, { status } as never, as, 'en-US');
/** The status of the account, which only a removal changes. */
const statusOf = (w: World, id: string) => w.db.stored().users.find((u) => u.id === id)?.status;
/** The status of the membership in the tenant, which the status route writes (ALY-305). */
const membershipOf = (w: World, id: string) => w.db.stored().tenantUsers.find((t) => t.user_id === id)?.status;

describe('PATCH /users/:id/status only needs someone left who can undo it (AC-12, D-09)', () => {
  it.each(['inactive', 'suspended'])('%s: the only holder of another right is accepted while somebody else holds update', async (status) => {
    const w = world([ALICE, DANA], STATUS_GROUPS);

    await setStatus(w, 'alice', status);

    expect(membershipOf(w, 'alice')).toBe('suspended');
  });

  it.each(['inactive', 'suspended'])('%s: the last active holder of update cannot do it to themselves', async (status) => {
    const w = world([ALICE, BOB], STATUS_GROUPS);
    const before = w.db.stored();

    const error = await refusal(setStatus(w, 'alice', status, { user: { ...req.user, userId: 'alice' } }));

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toEqual({
      code: 'access_groups.last_permission_holder',
      message: `access_groups.last_permission_holder: ${UPDATE}`,
      details: { permissions: [UPDATE] },
    });
    expect(w.db.stored()).toEqual(before);
  });

  it('two managers deactivating each other, one after the other: the second is refused', async () => {
    const w = world([ALICE, DANA], STATUS_GROUPS);

    await setStatus(w, 'dana', 'inactive', { user: { ...req.user, userId: 'alice' } });
    const error = await refusal(setStatus(w, 'alice', 'inactive', { user: { ...req.user, userId: 'dana' } }));

    expect(error?.getStatus()).toBe(409);
    expect(membershipOf(w, 'alice')).toBe('active');
  });

  it('is not refused when nobody active held update before', async () => {
    const w = world([BOB, { ...DANA, userStatus: 'inactive' }], STATUS_GROUPS);

    await setStatus(w, 'bob', 'inactive');

    expect(membershipOf(w, 'bob')).toBe('suspended');
  });

  it('reactivation still works, with no holder comparison', async () => {
    const w = world([{ ...ALICE, tenantStatus: 'suspended' }, BOB], STATUS_GROUPS);

    await setStatus(w, 'alice', 'active');

    expect(membershipOf(w, 'alice')).toBe('active');
    expect(w.db.log.some((entry) => entry.includes('accessGroupPermission.findMany'))).toBe(false);
  });

  it('locks the user row, then the tenant, and keeps reads and writes in that transaction (AC-10, D-06)', async () => {
    const w = world([ALICE, DANA], STATUS_GROUPS);

    await setStatus(w, 'alice', 'inactive');

    const inTx = w.db.log.filter((entry) => entry.startsWith('tx:'));
    expect(inTx.slice(0, 3)).toEqual(['tx:user-row-lock', 'tx:lock permission-holders:tenant-1', 'tx:accessGroupPermission.findMany']);
    expect(inTx[inTx.length - 1]).toBe('tx:accessGroupPermission.findMany');
    expect(w.db.log.filter((entry) => entry.startsWith('root:'))).toEqual([]);
  });
});

describe('DELETE /users/:id of a person with another membership (partial removal)', () => {
  it('is refused too and leaves the grants alone (AC-08)', async () => {
    const w = world([{ ...ALICE, elsewhere: true }, BOB]);
    const before = w.db.stored();

    await expect(w.users.delete('alice', req, 'en-US')).rejects.toBeInstanceOf(ConflictException);

    expect(w.db.stored()).toEqual(before);
    expect(w.oauth.listActiveGrantIdsForUser).not.toHaveBeenCalled();
  });
});

describe('changes that can only add rights are not checked', () => {
  it('placing a person who holds nothing yet still works when a right has a single holder', async () => {
    const w = world([ALICE, CAROL]);

    await w.groups.addUserToGroup('g-basic', { userId: 'carol' }, req, 'en-US');

    expect(w.db.stored().links).toContainEqual({ user_id: 'tu-carol', group_id: 'g-basic' });
  });

  it('a first group only adds the link: no delete, no lock, no holder check (AC-13)', async () => {
    const w = world([ALICE, { id: 'carol' }]);

    await w.groups.addUserToGroup('g-basic', { userId: 'carol' }, req, 'en-US');

    expect(w.db.stored().links).toContainEqual({ user_id: 'tu-carol', group_id: 'g-basic' });
    expect(w.db.log.filter((entry) => /:lock|deleteMany|accessGroupPermission/.test(entry))).toEqual([]);
    // decided by a read in the same transaction as the write
    expect(w.db.log.filter((entry) => entry.includes('tenantUserAccessGroup'))).toEqual([
      'tx:tenantUserAccessGroup.findFirst',
      'tx:tenantUserAccessGroup.create',
    ]);
  });

  it('a failing rename with is_default leaves the default flags of the other groups (AC-14)', async () => {
    const w = world([ALICE]);
    const before = w.db.stored();
    w.db.fail('accessGroup.update');

    await expect(w.groups.update('g-admin', { name: 'New', is_default: true }, req, 'en-US')).rejects.toMatchObject({ status: 400 });

    expect(w.db.stored()).toEqual(before);
    expect(w.db.log).toContain('tx:accessGroup.updateMany');
    expect(w.db.log.some((entry) => entry.includes(':lock'))).toBe(false);
  });

  it('a rename without permissions takes no lock', async () => {
    const w = world([ALICE]);

    await w.groups.update('g-admin', { name: 'New' }, req, 'en-US');

    expect(w.db.log.some((entry) => entry.includes(':lock'))).toBe(false);
  });

  it('every right is covered, not only manage (D-07)', async () => {
    const w = world([ALICE]);

    const error: any = await w.users.delete('alice', req, 'en-US').then(() => undefined, (e) => e);

    expect(error.getResponse().details).toEqual({ permissions: [MANAGE, 'skills:select'] });
  });
});

const MANAGER_GROUPS = {
  'g-admin': [MANAGE, UPDATE],
  'g-lead': [UPDATE],
  'g-basic': ['skills:select'],
  'g-revoked': [`${MANAGE}!`],
  'g-elsewhere': [MANAGE],
  'g-none': [],
};
const LEA: Member = { id: 'lea', group: 'g-lead' };
const asLea = (permissions: string[] | undefined = [UPDATE]) => ({ user: { userId: 'lea', tenantId: 'tenant-1', permissions } });
const REFUSED = 'users.access_manager_protected';

function managers(members: Member[] = [ALICE, LEA, BOB]) {
  return world(members, MANAGER_GROUPS, ['g-elsewhere']);
}

describe('PATCH /users/:id/status on a person who manages access (ALY-302)', () => {
  it.each([
    ['active', 'inactive'],
    ['active', 'suspended'],
    ['suspended', 'inactive'],
  ])('AC-01: without manage, %s to %s is 403 and writes nothing, spaces included', async (from, to) => {
    const w = managers([{ ...ALICE, userStatus: from }, LEA, BOB]);
    const before = w.db.stored();

    const error = await refusal(setStatus(w, 'alice', to, asLea()));

    expect(error?.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual({ code: REFUSED, message: REFUSED });
    expect(w.db.stored()).toEqual(before);
  });

  it.each([[asLea()], [req]])('ALY-332 AC-23: an invited manager is not deactivated by anybody, with one answer', async (as) => {
    const w = managers([{ ...ALICE, userStatus: 'invited' }, LEA, BOB]);
    const before = w.db.stored();

    const error = await refusal(setStatus(w, 'alice', 'inactive', as as typeof req));

    expect(error?.getStatus()).toBe(403);
    expect(error.message).toBe('Invalid status transition: invited -> inactive. Allowed: ');
    expect(w.db.stored()).toEqual(before);
  });

  it('AC-01: caller permissions missing count as no right', async () => {
    const w = managers();
    const before = w.db.stored();

    const error = await refusal(w.users.updateStatus('alice', { status: 'inactive' } as never, { user: { userId: 'lea', tenantId: 'tenant-1' } }, 'en-US'));

    expect(error?.getStatus()).toBe(403);
    expect(w.db.stored()).toEqual(before);
  });

  it('AC-02: a caller who manages access passes', async () => {
    const w = managers();

    await setStatus(w, 'alice', 'inactive', asLea([UPDATE, MANAGE]));

    expect(membershipOf(w, 'alice')).toBe('suspended');
  });

  it.each<[string, string]>([
    ['a person whose group does not give manage', 'g-basic'],
    ['a manage row that is not granted', 'g-revoked'],
    ['a manage group of another tenant', 'g-elsewhere'],
  ])('AC-03, D-03: %s passes', async (_label, group) => {
    const w = managers([ALICE, LEA, { id: 'bob', group }]);

    await setStatus(w, 'bob', 'inactive', asLea());

    expect(membershipOf(w, 'bob')).toBe('suspended');
  });

  /** The accounts a deactivated person can have: an invite that was not accepted stays `invited` (AC-07). */
  const DEACTIVATED = ['active', 'invited'];
  const MARIO: Member = { id: 'mario', group: 'g-admin' };
  /** alice (deactivated, with that account status) is brought back; `others` are the rest of the tenant besides lea. */
  const returning = (account: string, others: Member[] = [MARIO]) =>
    managers([{ ...ALICE, userStatus: account, tenantStatus: 'suspended' }, LEA, ...others]);

  it.each(DEACTIVATED)('AC-04: without manage, a deactivated manager with an %s account is not brought back while another manager is active', async (from) => {
    const w = returning(from);
    const before = w.db.stored();

    const error = await refusal(setStatus(w, 'alice', 'active', asLea()));

    expect(error?.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual({ code: REFUSED, message: REFUSED });
    expect(w.db.stored()).toEqual(before);
  });

  it('AC-04: caller permissions missing count as no right', async () => {
    const w = returning('active');
    const as = { user: { userId: 'lea', tenantId: 'tenant-1' } } as ReturnType<typeof asLea>;

    expect((await refusal(setStatus(w, 'alice', 'active', as)))?.getStatus()).toBe(403);
    expect(membershipOf(w, 'alice')).toBe('suspended');
  });

  // back to the state they were in: a member, or invited when they never accepted (ALY-332 AC-24)
  it.each(DEACTIVATED)('AC-09: with no active manager left, a deactivated manager with an %s account is brought back with update only', async (from) => {
    const w = returning(from, []);

    await setStatus(w, 'alice', 'active', asLea());

    expect(membershipOf(w, 'alice')).toBe(from);
  });

  it.each<[string, Partial<Member>]>([
    ['an invited manager', { userStatus: 'invited' }],
    ['an inactive manager', { userStatus: 'inactive' }],
    ['a suspended manager', { userStatus: 'suspended' }],
    ['a manager whose membership is not active', { tenantStatus: 'inactive' }],
    ['a deactivated manager', { tenantStatus: 'suspended' }],
    ['a manager of another tenant', { group: 'g-elsewhere' }],
    ['a manage row that is not granted', { group: 'g-revoked' }],
    ['a holder of update only', { group: 'g-lead' }],
  ])('AC-09, D-03: %s does not count as an active manager', async (_label, other) => {
    const w = returning('active', [{ ...MARIO, ...other }]);

    await setStatus(w, 'alice', 'active', asLea());

    expect(membershipOf(w, 'alice')).toBe('active');
  });

  it('AC-10, AC-04: of two reactivations one after the other, the second finds an active manager', async () => {
    const w = managers([{ ...ALICE, tenantStatus: 'suspended' }, { ...MARIO, tenantStatus: 'suspended' }, LEA]);

    await setStatus(w, 'alice', 'active', asLea());

    expect((await refusal(setStatus(w, 'mario', 'active', asLea())))?.getStatus()).toBe(403);
    expect(membershipOf(w, 'mario')).toBe('suspended');
  });

  it('AC-02: a caller who manages access reactivates', async () => {
    const w = returning('active');

    await setStatus(w, 'alice', 'active', asLea([UPDATE, MANAGE]));

    expect(membershipOf(w, 'alice')).toBe('active');
  });

  it('AC-03: a person whose group does not give manage is reactivated with update only', async () => {
    const w = managers([ALICE, LEA, { ...BOB, tenantStatus: 'suspended' }]);

    await setStatus(w, 'bob', 'active', asLea());

    expect(membershipOf(w, 'bob')).toBe('active');
  });

  it('D-07: the user row lock comes before the tenant lock, and the write after both and after the access read', async () => {
    const w = returning('active', []);

    await setStatus(w, 'alice', 'active', asLea());

    const at = (entry: string) => w.db.log.indexOf(entry);
    const order = ['tx:user-row-lock', 'tx:lock permission-holders:tenant-1', 'tx:accessGroupPermission.findFirst', 'tx:tenantUser.updateMany'];
    expect(order.map(at)).not.toContain(-1);
    expect(order.map(at)).toEqual(order.map(at).sort((x, y) => x - y));
  });

  it('AC-05: the 403 wins over the 409 when both apply', async () => {
    const w = managers([ALICE, BOB]);
    const before = w.db.stored();

    const error = await refusal(setStatus(w, 'alice', 'inactive', { user: { userId: 'alice', tenantId: 'tenant-1', permissions: [UPDATE] } }));

    expect(error?.getStatus()).toBe(403);
    expect(w.db.stored()).toEqual(before);
  });

  it('D-01: the target is read on the transaction, after the user row lock and the tenant lock, before the write', async () => {
    const w = managers();

    await setStatus(w, 'bob', 'inactive', asLea());

    const read = w.db.log.indexOf('tx:accessGroupPermission.findFirst');
    expect(read).toBeGreaterThan(w.db.log.indexOf('tx:lock permission-holders:tenant-1'));
    expect(w.db.log.indexOf('tx:lock permission-holders:tenant-1')).toBeGreaterThan(w.db.log.indexOf('tx:user-row-lock'));
    expect(read).toBeLessThan(w.db.log.indexOf('tx:tenantUser.updateMany'));
    expect(w.db.log.filter((entry) => entry.startsWith('root:'))).toEqual([]);
  });

  it.each([
    ['en-US', 'Only someone who manages access can change the access of a person who manages access'],
    ['pt-BR', 'Só quem gerencia acessos pode mudar o acesso de uma pessoa que gerencia acessos'],
    ['es-ES', 'Solo quien gestiona accesos puede cambiar el acceso de una persona que gestiona accesos'],
  ])('D-04: %s has the message', (lang, text) => {
    const locale = JSON.parse(readFileSync(join(process.cwd(), 'src/i18n/locales', `${lang}.json`), 'utf8'));
    expect(locale.users.access_manager_protected).toBe(text);
    expect(locale.users.cannot_deactivate_access_manager).toBeUndefined();
  });
});

const INSERT = 'access_management:insert';
const placer = (permissions: string[] | undefined = [INSERT, 'skills:select'], userId = 'lea') => ({
  user: { userId, tenantId: 'tenant-1', permissions },
});
type Caller = ReturnType<typeof placer>;

/** The two group routes that move a person: `from` is the group in the URL of the second one. */
const moves: Array<[string, (w: World, id: string, from: string, to: string, as: Caller) => Promise<unknown>]> = [
  ['POST /access-groups/:id/users', (w, id, _from, to, as) => w.groups.addUserToGroup(to, { userId: id }, as, 'en-US')],
  ['PATCH /access-groups/:id/users/:userId', (w, id, from, to, as) => w.groups.changeUserGroup(from, id, { newGroupId: to }, as, 'en-US')],
];
const linkOf = (w: World, id: string) => w.db.stored().links.find((l) => l.user_id === `tu-${id}`)?.group_id;

describe.each(moves)('%s on a person who manages access (ALY-302)', (_route, move) => {
  it('AC-06: without manage it is 403, the group stays and nothing is written', async () => {
    const w = managers();
    const before = w.db.stored();

    const error = await refusal(move(w, 'alice', 'g-admin', 'g-basic', placer()));

    expect(error?.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual({ code: REFUSED, message: REFUSED });
    expect(w.db.stored()).toEqual(before);
  });

  it('moving and then deactivating stops at the first step', async () => {
    const w = managers();
    const before = w.db.stored();
    const as = placer([INSERT, UPDATE, 'skills:select']);

    expect((await refusal(move(w, 'alice', 'g-admin', 'g-basic', as)))?.getStatus()).toBe(403);
    expect((await refusal(setStatus(w, 'alice', 'inactive', as)))?.getStatus()).toBe(403);
    expect(w.db.stored()).toEqual(before);
  });

  it('AC-07: a caller who manages access moves them', async () => {
    const w = managers([ALICE, LEA, { id: 'mia', group: 'g-admin' }]);

    await move(w, 'alice', 'g-admin', 'g-basic', placer([MANAGE, 'skills:select']));

    expect(linkOf(w, 'alice')).toBe('g-basic');
  });

  it.each<[string, string]>([
    ['whose group does not give manage', 'g-lead'],
    ['whose manage row is not granted', 'g-revoked'],
    ['whose manage group is of another tenant', 'g-elsewhere'],
  ])('AC-07, D-03: without manage, a person %s is moved', async (_label, group) => {
    const w = managers([ALICE, LEA, { id: 'bob', group }]);

    // the URL group has to be one of the tenant
    const from = group === 'g-elsewhere' ? 'g-lead' : group;
    await move(w, 'bob', from, 'g-basic', placer([INSERT, UPDATE, 'skills:select']));

    expect(linkOf(w, 'bob')).toBe('g-basic');
  });

  it('AC-08: the own-group refusal comes first', async () => {
    const w = managers();

    const error = await refusal(move(w, 'alice', 'g-admin', 'g-basic', placer([INSERT, 'skills:select'], 'alice')));

    expect(error?.getStatus()).toBe(403);
    expect(JSON.stringify(error.getResponse())).toContain('cannot_change_own_access_group');
  });

  it('AC-08: the refusal to give a right the caller lacks comes first', async () => {
    const w = managers();

    const error = await refusal(move(w, 'alice', 'g-admin', 'g-lead', placer([INSERT])));

    expect(error?.getResponse().code).toBe('access_groups.cannot_grant_missing_permission');
  });

  it('AC-05: the 403 wins over the 409 when both apply', async () => {
    const w = managers([ALICE, BOB]);
    const before = w.db.stored();

    const error = await refusal(move(w, 'alice', 'g-admin', 'g-basic', placer()));

    expect(error?.getResponse().code).toBe(REFUSED);
    expect(w.db.stored()).toEqual(before);
  });

  it('D-01: missing caller permissions count as no right', async () => {
    const w = managers();
    const as = { user: { userId: 'lea', tenantId: 'tenant-1' } } as Caller;

    const error = await refusal(move(w, 'alice', 'g-admin', 'g-none', as));

    expect(error?.getResponse().code).toBe(REFUSED);
    expect(linkOf(w, 'alice')).toBe('g-admin');
  });

  it('D-01: the person is read on the transaction, after the tenant lock and before the delete', async () => {
    // mia keeps bob's right held, so the move itself is allowed
    const w = managers([ALICE, LEA, BOB, { id: 'mia', group: 'g-basic' }]);

    await move(w, 'bob', 'g-basic', 'g-none', placer());

    const read = w.db.log.indexOf('tx:accessGroupPermission.findFirst');
    const lock = w.db.log.indexOf('tx:lock permission-holders:tenant-1');
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThan(lock);
    expect(read).toBeLessThan(w.db.log.indexOf('tx:tenantUserAccessGroup.deleteMany'));
  });
});

describe('placing a person without a group (ALY-302 AC-07)', () => {
  it('POST /access-groups/:id/users adds the link with no lock and no extra read', async () => {
    const w = managers([ALICE, LEA, { id: 'carol' }]);

    await w.groups.addUserToGroup('g-basic', { userId: 'carol' }, placer(), 'en-US');

    expect(linkOf(w, 'carol')).toBe('g-basic');
    expect(w.db.log.filter((entry) => /:lock|accessGroupPermission|deleteMany/.test(entry))).toEqual([]);
  });

  it('the placement used when a user is created checks nobody', async () => {
    const w = managers([ALICE, LEA, { id: 'mia', group: 'g-admin' }]);

    await w.groupsService.addUserToGroups('alice', ['g-lead'], 'tenant-1');

    expect(linkOf(w, 'alice')).toBe('g-lead');
    expect(w.db.log).not.toContain('tx:accessGroupPermission.findFirst');
  });
});

describe('DELETE /users/:id of a person who manages access (ALY-302 AC-11, AC-12)', () => {
  const DELETE = 'access_management:delete';
  const deleter = (permissions: string[] = [DELETE]) => asLea(permissions);
  const remove = (w: World, id: string, as: ReturnType<typeof asLea> = deleter()) => w.users.delete(id, as, 'en-US');
  const MARIO: Member = { id: 'mario', group: 'g-admin' };

  function expectNothingDone(w: World, before: ReturnType<World['db']['stored']>) {
    expect(w.db.stored()).toEqual(before);
    expect(w.supabase.deleteUser).not.toHaveBeenCalled();
    expect(w.oauth.listActiveGrantIdsForUser).not.toHaveBeenCalled();
    expect(w.oauth.revoke).not.toHaveBeenCalled();
  }

  describe.each([
    ['removal', false],
    ['removal from one of several organizations', true],
  ])('%s', (_label, elsewhere) => {
    it.each(['active', 'inactive', 'suspended', 'invited'])('AC-11: without manage, a %s manager is not removed', async (userStatus) => {
      const w = managers([{ ...ALICE, userStatus, elsewhere }, LEA, MARIO]);
      const before = w.db.stored();

      const error = await refusal(remove(w, 'alice'));

      expect(error?.getStatus()).toBe(403);
      expect(error.getResponse()).toEqual({ code: REFUSED, message: REFUSED });
      expectNothingDone(w, before);
    });
  });

  it('AC-05: the 403 wins over the 409 for the last manager', async () => {
    const w = managers([ALICE, LEA]);
    const before = w.db.stored();

    expect((await refusal(remove(w, 'alice')))?.getResponse().code).toBe(REFUSED);
    expectNothingDone(w, before);
  });

  it('AC-11: missing caller permissions count as no right', async () => {
    const w = managers([ALICE, LEA, MARIO]);
    const before = w.db.stored();
    const as = { user: { userId: 'lea', tenantId: 'tenant-1' } } as ReturnType<typeof asLea>;

    expect((await refusal(remove(w, 'alice', as)))?.getStatus()).toBe(403);
    expectNothingDone(w, before);
  });

  it('AC-12: a caller who manages access removes a manager', async () => {
    const w = managers([ALICE, LEA, MARIO, { id: 'mia', group: 'g-basic' }]);

    await expect(remove(w, 'alice', deleter([DELETE, MANAGE]))).resolves.toBeDefined();

    expect(statusOf(w, 'alice')).toBe('deleted');
  });

  it('AC-12: and still gets the 409 for the last holder', async () => {
    const w = managers([ALICE, LEA]);

    const error = await refusal(remove(w, 'alice', deleter([DELETE, MANAGE])));

    expect(error?.getStatus()).toBe(409);
  });

  it.each<[string, string]>([
    ['does not give manage', 'g-basic'],
    ['has a manage row that is not granted', 'g-revoked'],
    ['belongs to another tenant', 'g-elsewhere'],
  ])('AC-12, D-03: a person whose group %s is removed without manage', async (_label, group) => {
    const w = managers([ALICE, LEA, { id: 'bob', group }, { id: 'mia', group: 'g-basic' }]);

    await remove(w, 'bob');

    expect(statusOf(w, 'bob')).toBe('deleted');
  });

  it.each([
    ['full', 'deleted', 1],
    ['partial', 'active', 0],
  ])('AC-12: a retry of an applied %s removal passes without manage', async (_label, status, supabaseCalls) => {
    const w = managers([{ ...ALICE, userStatus: status, tenantStatus: 'inactive', elsewhere: true }, LEA]);
    jest
      .spyOn(w.usersRepository, 'getByTenantAnyStatus')
      .mockResolvedValue({ id: 'alice', status, tenant_users: [{ status: 'inactive' }] } as never);

    await expect(remove(w, 'alice')).resolves.toBeDefined();

    expect(w.oauth.listActiveGrantIdsForUser).toHaveBeenCalled();
    expect(w.supabase.deleteUser).toHaveBeenCalledTimes(supabaseCalls);
    expect(w.db.log.filter((entry) => entry.startsWith('tx:'))).toEqual([]);
  });

  it('D-01: the person is read on the transaction, after both locks and before anything else', async () => {
    const w = managers([ALICE, LEA, { id: 'bob', group: 'g-basic' }, { id: 'mia', group: 'g-basic' }]);

    await remove(w, 'bob');

    const inTx = w.db.log.filter((entry) => entry.startsWith('tx:'));
    expect(inTx.slice(0, 5)).toEqual([
      'tx:user-row-lock',
      'tx:lock permission-holders:tenant-1',
      'tx:accessGroupPermission.findMany',
      'tx:accessGroupPermission.findMany',
      'tx:accessGroupPermission.findFirst',
    ]);
  });
});
