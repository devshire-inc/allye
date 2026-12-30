import {
  findTeamInTenant,
  isMemberOrInvited,
} from '../../../../modules/team-members/domain/team-in-tenant.js';

describe('team-in-tenant', () => {
  const db = {
    team: { findFirst: jest.fn() },
    tenantUser: { findFirst: jest.fn() },
  };

  beforeEach(() => jest.clearAllMocks());

  describe('findTeamInTenant', () => {
    it('queries one live team of the tenant', async () => {
      db.team.findFirst.mockResolvedValue({ id: 'team-1' });

      const result = await findTeamInTenant(db as any, 'tenant-1', 'team-1');

      expect(result).toEqual({ id: 'team-1' });
      expect(db.team.findFirst).toHaveBeenCalledTimes(1);
      expect(db.team.findFirst).toHaveBeenCalledWith({
        where: { id: 'team-1', tenant_id: 'tenant-1', deleted_at: null },
        select: { id: true },
      });
    });

    it('returns null for a team of another tenant, a deleted team or an unknown id (same query)', async () => {
      db.team.findFirst.mockResolvedValue(null);

      await expect(findTeamInTenant(db as any, 'tenant-1', 'foreign')).resolves.toBeNull();
      await expect(findTeamInTenant(db as any, 'tenant-1', 'deleted')).resolves.toBeNull();
      await expect(findTeamInTenant(db as any, 'tenant-1', 'unknown')).resolves.toBeNull();
      expect(db.team.findFirst).toHaveBeenCalledTimes(3);
    });
  });

  describe('isMemberOrInvited', () => {
    it('is true for a member and for a pending invite (ALY-332 AC-14)', async () => {
      db.tenantUser.findFirst.mockResolvedValue({ id: 'tu-1' });

      await expect(isMemberOrInvited(db as any, 'tenant-1', 'user-1')).resolves.toBe(true);
      expect(db.tenantUser.findFirst).toHaveBeenCalledWith({
        where: { tenant_id: 'tenant-1', user_id: 'user-1', status: { in: ['active', 'invited'] } },
        select: { id: true },
      });
    });

    it('is false for anybody else', async () => {
      db.tenantUser.findFirst.mockResolvedValue(null);

      await expect(isMemberOrInvited(db as any, 'tenant-1', 'user-1')).resolves.toBe(false);
    });
  });
});
