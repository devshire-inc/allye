/**
 * In-memory stand-in for the Prisma client, with rollback: what a transaction wrote is undone when it throws.
 * Every operation is logged with the client that ran it ("tx" or "root"). Not a database: it proves order,
 * transaction use and rollback, never real concurrency.
 */
export interface Member {
  id: string;
  userStatus?: string;
  tenantStatus?: string;
  /** Absent: the person has no group in the tenant yet. */
  group?: string;
  /** Another usable membership: removing the person here is then a partial removal. */
  elsewhere?: boolean;
}

const TENANT = 'tenant-1';

/** A right ending in "!" is a row with is_granted false; `foreign` groups belong to another tenant. */
export function fakePrisma(groups: Record<string, string[]>, members: Member[], foreign: string[] = []) {
  let state = {
    groups: Object.keys(groups).map((id) => ({ id, tenant_id: foreign.includes(id) ? 'tenant-2' : TENANT, name: id, is_default: id === 'g-basic' })),
    permissions: Object.entries(groups).flatMap(([group_id, keys]) =>
      keys.map((key) => {
        const [module, action] = key.replace('!', '').split(':');
        return { id: `${group_id}/${key}`, group_id, module, action, is_granted: !key.endsWith('!') };
      }),
    ),
    users: members.map((m) => ({ id: m.id, status: m.userStatus ?? 'active' })),
    tenantUsers: members.map((m) => ({ id: `tu-${m.id}`, user_id: m.id, tenant_id: TENANT, status: m.tenantStatus ?? 'active' })),
    links: members.flatMap((m) => (m.group ? [{ user_id: `tu-${m.id}`, group_id: m.group }] : [])),
    writes: [] as string[],
  };
  const log: string[] = [];
  const failing = new Set<string>();

  const grantsOf = (groupId: string) => state.permissions.filter((p) => p.group_id === groupId);
  const groupView = (id: string, tenantId: string) => {
    const group = state.groups.find((g) => g.id === id && g.tenant_id === tenantId);
    return group ? { ...group, group_permissions: grantsOf(id).map((p) => ({ ...p })), tenant_users: [] } : null;
  };
  const heldIn = (groupId: string, tenantId: string, userStatuses: string[], memberships: string[] = ['active']) =>
    state.links.some((link) => {
      const tenantUser = state.tenantUsers.find((t) => t.id === link.user_id);
      return (
        link.group_id === groupId &&
        tenantUser?.tenant_id === tenantId &&
        memberships.includes(tenantUser.status) &&
        userStatuses.includes(state.users.find((u) => u.id === tenantUser.user_id)?.status ?? '')
      );
    });

  function client(name: 'tx' | 'root') {
    const models: Record<string, Record<string, (args: any) => unknown>> = {
      accessGroup: {
        findFirst: ({ where }) => groupView(where.id, where.tenant_id),
        update: ({ where, data }) => {
          const group = state.groups.find((g) => g.id === where.id)!;
          Object.assign(group, data);
          return { ...group };
        },
        updateMany: ({ where, data }) => {
          state.groups.filter((g) => g.id !== where.id.not && g.is_default).forEach((g) => Object.assign(g, data));
          return { count: 1 };
        },
      },
      accessGroupPermission: {
        // One person's right in one tenant (ALY-302 D-01, D-03), as the where clause states it.
        findFirst: ({ where }) => {
          const tenantId = where.group.tenant_id;
          const member = where.group.tenant_users.some.user;
          // one person's right, or whether any active holder has it (ALY-302 AC-04)
          if (member.user_id === undefined) expect(member).toEqual({ tenant_id: tenantId, status: 'active', user: { status: 'active' } });
          else expect(member).toEqual({ tenant_id: tenantId, user_id: expect.any(String) });
          const linked = (groupId: string) =>
            state.groups.some((g) => g.id === groupId && g.tenant_id === tenantId) &&
            (member.user_id === undefined
              ? heldIn(groupId, tenantId, ['active'])
              : state.links.some((l) => l.group_id === groupId && l.user_id === `tu-${member.user_id}`));
          return (
            state.permissions.find(
              (p) => p.is_granted === where.is_granted && p.module === where.module && p.action === where.action && linked(p.group_id),
            ) ?? null
          );
        },
        // The holders query: D-05 as the where clause states it.
        findMany: ({ where }) => {
          const tenantId = where.group.tenant_id;
          const member = where.group.tenant_users.some.user;
          expect(where.is_granted).toBe(true);
          expect(member).toEqual({ tenant_id: tenantId, status: expect.anything(), user: { status: expect.anything() } });
          // active holders only, or active and deactivated ones (ALY-305 D-08); invited and deleted accounts never count
          const listed = (asked: string | { in: string[] }): string[] => (typeof asked === 'string' ? [asked] : asked.in);
          const memberships = listed(member.status);
          const statuses = listed(member.user.status);
          expect(['active|active', 'active,suspended|active,inactive,suspended']).toContain(`${memberships.join()}|${statuses.join()}`);
          return state.permissions.filter((p) => p.is_granted && heldIn(p.group_id, tenantId, statuses, memberships)).map((p) => ({ ...p }));
        },
        deleteMany: ({ where }) => {
          state.permissions = state.permissions.filter((p) => p.group_id !== where.group_id);
          return { count: 1 };
        },
        createMany: ({ data }) => {
          state.permissions.push(...data.map((row: any) => ({ id: `${row.group_id}/${row.module}:${row.action}`, ...row })));
          return { count: data.length };
        },
        update: ({ where, data }) => {
          const row = state.permissions.find((p) => p.id === where.id && p.group_id === where.group_id)!;
          Object.assign(row, data);
          return { ...row };
        },
      },
      tenantUser: {
        findFirst: ({ where }) => state.tenantUsers.find((t) => t.user_id === where.user_id && t.tenant_id === where.tenant_id) ?? null,
        findMany: ({ where }) => state.tenantUsers.filter((t) => t.user_id === where.user_id && t.tenant_id === where.tenant_id),
        // without a person: the members of the tenant that hold a seat; with one: their other organizations
        count: ({ where }) =>
          where.user_id === undefined
            ? state.tenantUsers.filter((t) => t.tenant_id === where.tenant_id && where.status.in.includes(t.status)).length
            : members.find((m) => m.id === where.user_id)?.elsewhere ? 1 : 0,
        updateMany: ({ where, data }) => {
          const statuses: string[] | undefined = where.status === undefined ? undefined : (where.status.in ?? [where.status]);
          const rows = state.tenantUsers.filter(
            (t) => t.user_id === where.user_id && t.tenant_id === where.tenant_id && (statuses?.includes(t.status) ?? true),
          );
          rows.forEach((t) => (t.status = data.status));
          return { count: rows.length };
        },
      },
      tenantUserAccessGroup: {
        findFirst: ({ where }) => state.links.find((l) => l.user_id === where.user_id) ?? null,
        deleteMany: ({ where }) => {
          const ids: string[] = where.user_id.in ?? [where.user_id];
          state.links = state.links.filter((l) => !ids.includes(l.user_id));
          return { count: 1 };
        },
        create: ({ data }) => {
          state.links.push({ user_id: data.user_id, group_id: data.group_id });
          return { ...data };
        },
      },
      user: {
        findFirst: ({ where }) => {
          const user = state.users.find((u) => u.id === where.id);
          if (!user) return null;
          return { ...user, tenant_users: state.tenantUsers.filter((t) => t.user_id === user.id).map((t) => ({ status: t.status })) };
        },
        update: ({ where, data }) => {
          const user = state.users.find((u) => u.id === where.id)!;
          if (data.status) user.status = data.status;
          return { ...user };
        },
      },
    };
    // Every other model of the removal: writes are recorded, so a rollback can be checked.
    const other = (model: string) =>
      new Proxy({}, {
        get: (_t, operation: string) => () => {
          if (operation === 'findMany' || operation === 'updateManyAndReturn') return [];
          state.writes.push(`${model}.${operation}`);
          return { count: 0 };
        },
      });
    return new Proxy({} as any, {
      get: (_t, property: string) => {
        if (property === 'then') return undefined;
        if (property === '$queryRaw') return async () => { log.push(`${name}:user-row-lock`); return []; };
        if (property === '$executeRaw') {
          return async (sql: { sql: string; values: unknown[] }) => {
            if (sql.sql.includes('pg_advisory_xact_lock')) log.push(`${name}:lock ${sql.values[0]}`);
            else state.writes.push('kb_spaces');
            return 0;
          };
        }
        if (property === '$transaction') {
          return async (work: (tx: unknown) => Promise<unknown>) => {
            const snapshot = structuredClone(state);
            try {
              return await work(client('tx'));
            } catch (error) {
              state = snapshot;
              throw error;
            }
          };
        }
        const model = models[property] ?? other(property);
        return new Proxy(model, {
          get: (target: any, operation: string) => async (args: unknown) => {
            log.push(`${name}:${property}.${operation}`);
            if (failing.has(`${property}.${operation}`)) throw new Error('write failed');
            return target[operation](args);
          },
        });
      },
    });
  }

  return {
    prisma: client('root'),
    log,
    /** Makes this operation throw, e.g. "accessGroup.update". */
    fail: (operation: string) => void failing.add(operation),
    /** Everything a refused change must leave untouched. */
    stored: () => structuredClone(state),
  };
}
