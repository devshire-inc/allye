import {
  getUserContext,
  setUserContext,
  invalidateUserContext,
  clearAllUserContext,
  getCacheStats,
  isUsableJwtContext,
  UserContext,
} from '../../../../common/cache/user-context.cache.js';

describe('User Context Cache', () => {
  const TEST_USER_ID = 'user-1';

  const createMockContext = (overrides: Partial<UserContext> = {}): UserContext => ({
    userId: TEST_USER_ID,
    tenantId: 'tenant-1',
    teamId: 'team-1',
    teamIds: ['team-1', 'team-2'],
    activeTeamId: 'team-1',
    ...overrides,
  });

  beforeEach(() => {
    clearAllUserContext();
  });

  describe('setUserContext / getUserContext', () => {
    it('should store and retrieve user context', () => {
      const ctx = createMockContext();
      setUserContext(TEST_USER_ID, ctx);

      const result = getUserContext(TEST_USER_ID);
      expect(result).toEqual(ctx);
    });

    it('should return null for non-existent user', () => {
      expect(getUserContext('unknown')).toBeNull();
    });

    it('should overwrite existing context', () => {
      setUserContext(TEST_USER_ID, createMockContext({ teamId: 'team-1' }));
      setUserContext(TEST_USER_ID, createMockContext({ teamId: 'team-2' }));

      const result = getUserContext(TEST_USER_ID);
      expect(result?.teamId).toBe('team-2');
    });

    it('should return null when entry has expired', () => {
      // Set with 0ms TTL (already expired)
      setUserContext(TEST_USER_ID, createMockContext(), 0);

      // Needs a small delay so Date.now() > expiresAt
      const result = getUserContext(TEST_USER_ID);
      // With TTL=0, expiresAt = Date.now() + 0 = exact now. Since Date.now() >= expiresAt, it may or may not expire.
      // Let's use a negative-like approach: actually TTL=0 means expiresAt = current time.
      // The check is Date.now() > entry.expiresAt. If exactly equal, won't expire.
      // Let's use TTL = -1 to guarantee expiration
      clearAllUserContext();
      const now = Date.now();
      jest.spyOn(Date, 'now')
        .mockReturnValueOnce(now) // for setUserContext
        .mockReturnValueOnce(now + 10000); // for getUserContext (10s later)
      
      setUserContext(TEST_USER_ID, createMockContext(), 1000); // 1s TTL
      const expired = getUserContext(TEST_USER_ID); // 10s later
      expect(expired).toBeNull();

      (Date.now as jest.Mock).mockRestore();
    });

    it('should remove expired entry from cache', () => {
      const now = Date.now();
      jest.spyOn(Date, 'now')
        .mockReturnValueOnce(now) // for set
        .mockReturnValueOnce(now + 10000) // for get (expired)
        .mockReturnValueOnce(now + 10000); // for stats

      setUserContext(TEST_USER_ID, createMockContext(), 1000);
      getUserContext(TEST_USER_ID); // triggers expiry + delete
      
      const stats = getCacheStats();
      expect(stats.size).toBe(0);

      (Date.now as jest.Mock).mockRestore();
    });
  });

  describe('invalidateUserContext', () => {
    it('should remove a specific user from cache', () => {
      setUserContext('user-1', createMockContext({ userId: 'user-1' }));
      setUserContext('user-2', createMockContext({ userId: 'user-2' }));

      invalidateUserContext('user-1');

      expect(getUserContext('user-1')).toBeNull();
      expect(getUserContext('user-2')).not.toBeNull();
    });

    it('should not throw for non-existent user', () => {
      expect(() => invalidateUserContext('nonexistent')).not.toThrow();
    });
  });

  describe('clearAllUserContext', () => {
    it('should remove all entries', () => {
      setUserContext('user-1', createMockContext({ userId: 'user-1' }));
      setUserContext('user-2', createMockContext({ userId: 'user-2' }));

      clearAllUserContext();

      expect(getUserContext('user-1')).toBeNull();
      expect(getUserContext('user-2')).toBeNull();
      expect(getCacheStats().size).toBe(0);
    });
  });

  describe('getCacheStats', () => {
    it('should return correct size and entries', () => {
      setUserContext('user-1', createMockContext({ userId: 'user-1' }));
      setUserContext('user-2', createMockContext({ userId: 'user-2' }));

      const stats = getCacheStats();
      expect(stats.size).toBe(2);
      expect(stats.entries).toContain('user-1');
      expect(stats.entries).toContain('user-2');
    });

    it('should return empty stats when cache is empty', () => {
      const stats = getCacheStats();
      expect(stats.size).toBe(0);
      expect(stats.entries).toEqual([]);
    });
  });

  describe('isUsableJwtContext (ALY-192 BR-03)', () => {
    const facts = { tenantMfaRequired: false, anyTenantMfaRequired: false };

    it('is usable with the tenant, both MFA booleans and, for an MFA tenant, the enrollment boolean', () => {
      expect(isUsableJwtContext(createMockContext(facts))).toBe(true);
      expect(isUsableJwtContext(createMockContext({ tenantMfaRequired: true, anyTenantMfaRequired: true, hasMfaEnrolled: true }))).toBe(true);
    });

    it.each([
      ['missing', undefined],
      ['null', null],
    ])('is a miss when anyTenantMfaRequired is %s', (_label, value) => {
      expect(isUsableJwtContext(createMockContext({ ...facts, anyTenantMfaRequired: value as never }))).toBe(false);
    });

    it('is a miss for an MFA tenant without the enrollment boolean', () => {
      expect(isUsableJwtContext(createMockContext({ tenantMfaRequired: true, anyTenantMfaRequired: true }))).toBe(false);
    });
  });
});
