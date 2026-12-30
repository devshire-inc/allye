import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ServiceUnavailableException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { ProfileService } from '../../../../access/auth/profile.service.js';
import { AuthBoundaryError } from '../../../../common/http/auth-boundary-error';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { SupportedLanguage } from '../../../../common/enums/supported-language.enum.js';

// ── Factories ────────────────────────────────────────────────────────

function createMockUser(overrides: Record<string, any> = {}) {
  return {
    id: 'user-1',
    name: 'John Doe',
    email: 'john@example.com',
    type: 'enterprise',
    status: 'active',
    language: 'en',
    metadata: '{}',
    created_at: new Date('2024-01-01'),
    updated_at: new Date('2024-06-01'),
    tenant_users: [
      {
        status: 'active',
        tenant: {
          id: 'tenant-1',
          status: 'active',
          name: 'Acme',
          type: 'enterprise',
          mfa_required: false,
          plan: { id: 'plan-1', name: 'Pro', type: 'paid' },
        },
      },
    ],
    team_members: [
      {
        role: 'member',
        team: {
          id: 'team-1',
          name: 'Dev',
          description: 'Dev team',
          prefix: 'DEV',
          tenant_id: 'tenant-1',
          deleted_at: null,
        },
      },
    ],
    settings: { theme: 'dark' },
    ...overrides,
  };
}

describe('ProfileService', () => {
  let service: ProfileService;
  let mockI18n: { translate: jest.Mock };
  let mockSupabase: Record<string, jest.Mock>;
  let mockPrisma: { user: { findUnique: jest.Mock; update: jest.Mock } };
  let mockPermissions: { getPermissionsAsStrings: jest.Mock };
  let mockTerms: { getStatus: jest.Mock; getCurrentVersions: jest.Mock };

  beforeEach(async () => {
    mockI18n = { translate: jest.fn().mockImplementation((key: string) => key) };
    mockSupabase = {
      updateUserProfile: jest.fn().mockResolvedValue(undefined),
      confirmUserEmail: jest.fn().mockResolvedValue(undefined),
      listMfaFactors: jest.fn().mockResolvedValue({ factors: [] }),
      getAuthMethods: jest.fn().mockResolvedValue({ hasPassword: true, providers: [] }),
    };
    mockPrisma = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    mockPermissions = {
      getPermissionsAsStrings: jest.fn().mockResolvedValue(['read:all', 'write:all']),
    };

    mockTerms = {
      getStatus: jest.fn().mockResolvedValue({
        termsAcceptanceRequired: false,
        termsVersions: { terms: 'T1', privacy: 'P1' },
      }),
      getCurrentVersions: jest.fn().mockReturnValue({ terms: 'T1', privacy: 'P1' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProfileService,
        { provide: I18nService, useValue: mockI18n },
        { provide: SupabaseService, useValue: mockSupabase },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: PermissionsService, useValue: mockPermissions },
        { provide: TermsService, useValue: mockTerms },
      ],
    }).compile();

    service = module.get<ProfileService>(ProfileService);
  });

  // ALY-241 AC-08 / AC-09 / NFR-01: terms acceptance status on the web profile
  describe('getProfile() terms acceptance status', () => {
    beforeEach(() => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());
    });

    it('returns true and the current versions when a current version has no acceptance row', async () => {
      mockTerms.getStatus.mockResolvedValue({
        termsAcceptanceRequired: true,
        termsVersions: { terms: 'T1', privacy: 'P1' },
      });
      const result = await service.getProfile('user-1');
      expect(result.termsAcceptanceRequired).toBe(true);
      expect(result.termsVersions).toEqual({ terms: 'T1', privacy: 'P1' });
    });

    it('returns false when every current version is accepted', async () => {
      const result = await service.getProfile('user-1');
      expect(result.termsAcceptanceRequired).toBe(false);
      expect(result.termsVersions).toEqual({ terms: 'T1', privacy: 'P1' });
    });

    it('falls back to required=true with current versions when the status query throws, without a 500', async () => {
      mockTerms.getStatus.mockRejectedValue(new Error('db down'));
      const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      const result = await service.getProfile('user-1');
      expect(result.termsAcceptanceRequired).toBe(true);
      expect(result.termsVersions).toEqual({ terms: 'T1', privacy: 'P1' });
      expect(result.user.id).toBe('user-1');
      expect(warn).toHaveBeenCalledWith('profile_terms_status_failed', { data: { userId: 'user-1' } });
      warn.mockRestore();
    });

    it('does not carry the flag for an MCP delegated identity and never queries it', async () => {
      const result = await service.getProfile('user-1', { tenantId: 'tenant-1', identityMode: 'mcp' });
      expect(result).not.toHaveProperty('termsAcceptanceRequired');
      expect(result).not.toHaveProperty('termsVersions');
      expect(mockTerms.getStatus).not.toHaveBeenCalled();
    });

    it('runs exactly one status query per profile read', async () => {
      await service.getProfile('user-1');
      expect(mockTerms.getStatus).toHaveBeenCalledTimes(1);
      expect(mockTerms.getStatus).toHaveBeenCalledWith('user-1');
    });

    it('is computed fresh on every read: accept then read answers false', async () => {
      mockTerms.getStatus
        .mockResolvedValueOnce({ termsAcceptanceRequired: true, termsVersions: { terms: 'T1', privacy: 'P1' } })
        .mockResolvedValueOnce({ termsAcceptanceRequired: false, termsVersions: { terms: 'T1', privacy: 'P1' } });
      expect((await service.getProfile('user-1')).termsAcceptanceRequired).toBe(true);
      expect((await service.getProfile('user-1')).termsAcceptanceRequired).toBe(false);
      expect(mockTerms.getStatus).toHaveBeenCalledTimes(2);
    });
  });

  // ALY-249: hasPassword / authProviders on the web profile
  describe('getProfile() auth methods', () => {
    beforeEach(() => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());
    });

    it('password only: hasPassword true, no providers', async () => {
      mockSupabase.getAuthMethods.mockResolvedValue({ hasPassword: true, providers: [] });
      const result = await service.getProfile('user-1');
      expect(result.hasPassword).toBe(true);
      expect(result.authProviders).toEqual([]);
      expect(mockSupabase.getAuthMethods).toHaveBeenCalledWith('user-1');
    });

    it('provider only: hasPassword false with the provider', async () => {
      mockSupabase.getAuthMethods.mockResolvedValue({ hasPassword: false, providers: ['google'] });
      const result = await service.getProfile('user-1');
      expect(result.hasPassword).toBe(false);
      expect(result.authProviders).toEqual(['google']);
    });

    it('password and providers: both returned in order', async () => {
      mockSupabase.getAuthMethods.mockResolvedValue({ hasPassword: true, providers: ['google', 'github'] });
      const result = await service.getProfile('user-1');
      expect(result.hasPassword).toBe(true);
      expect(result.authProviders).toEqual(['google', 'github']);
    });

    it('unknown provider only: hasPassword false, no providers', async () => {
      mockSupabase.getAuthMethods.mockResolvedValue({ hasPassword: false, providers: [] });
      const result = await service.getProfile('user-1');
      expect(result.hasPassword).toBe(false);
      expect(result.authProviders).toEqual([]);
    });

    it('lookup error: defaults to hasPassword true, [] and warns with the user id only', async () => {
      mockSupabase.getAuthMethods.mockRejectedValue(new Error('boom john@example.com'));
      const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      const result = await service.getProfile('user-1');
      expect(result.hasPassword).toBe(true);
      expect(result.authProviders).toEqual([]);
      expect(warn).toHaveBeenCalledWith('profile_auth_methods_failed', { data: { userId: 'user-1' } });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('john@example.com');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('boom');
      warn.mockRestore();
    });

    it('MCP mode: no lookup and fields absent', async () => {
      const result = await service.getProfile('user-1', { tenantId: 'tenant-1', identityMode: 'mcp' });
      expect(mockSupabase.getAuthMethods).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('hasPassword');
      expect(result).not.toHaveProperty('authProviders');
    });

    it('MFA failure does not affect the auth methods result', async () => {
      mockSupabase.listMfaFactors.mockRejectedValue(new Error('mfa down'));
      mockSupabase.getAuthMethods.mockResolvedValue({ hasPassword: false, providers: ['github'] });
      const result = await service.getProfile('user-1');
      expect(result.mfaEnrolled).toBe(false);
      expect(result.hasPassword).toBe(false);
      expect(result.authProviders).toEqual(['github']);
    });

    it('auth methods failure does not affect the MFA result', async () => {
      mockSupabase.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
      mockSupabase.getAuthMethods.mockRejectedValue(new Error('auth down'));
      const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      const result = await service.getProfile('user-1');
      expect(result.mfaEnrolled).toBe(true);
      expect(result.hasPassword).toBe(true);
      warn.mockRestore();
    });

    it('adds no extra identity data to the response', async () => {
      mockSupabase.getAuthMethods.mockResolvedValue({
        hasPassword: false,
        providers: ['google'],
        identities: [{ id: 'identity-secret', identity_data: { email: 'x@y.z' } }],
        access_token: 'tok',
      });
      const result = await service.getProfile('user-1');
      const json = JSON.stringify(result);
      expect(json).not.toContain('identity-secret');
      expect(json).not.toContain('x@y.z');
      expect(json).not.toContain('tok"');
      expect(result).not.toHaveProperty('identities');
      expect(result).not.toHaveProperty('access_token');
    });
  });

  // ── getProfile ─────────────────────────────────────────────────────
  describe('getProfile()', () => {
    it('should return full profile with permissions and settings', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1', { tenantId: 'tenant-1' });

      expect(result.user.id).toBe('user-1');
      expect(result.user.name).toBe('John Doe');
      expect(result.tenant?.id).toBe('tenant-1');
      expect(result.tenant?.plan).toEqual({ id: 'plan-1', name: 'Pro', type: 'paid' });
      expect(result.teams).toHaveLength(1);
      expect(result.teams[0].id).toBe('team-1');
      expect(result.team?.id).toBe('team-1');
      expect(result.settings.theme).toBe('dark');
      expect(result.permissions).toEqual(['read:all', 'write:all']);
      expect(result.mfaEnrolled).toBe(false);
      expect(result).not.toHaveProperty('coreDocuments');
      expect(result).not.toHaveProperty('userDocuments');
    });

    it('should throw NotFoundException when user not found', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(service.getProfile('nonexistent')).rejects.toThrow(NotFoundException);
    });

    it('should use specific tenantId from options', async () => {
      const user = createMockUser({
        tenant_users: [
          {
            tenant: {
              id: 'tenant-1',
              name: 'Acme',
              type: 'enterprise',
              mfa_required: false,
              plan: null,
            },
          },
          {
            tenant: {
              id: 'tenant-2',
              name: 'Beta Corp',
              type: 'individual',
              mfa_required: true,
              plan: { id: 'plan-2', name: 'Free', type: 'free' },
            },
          },
        ],
      });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1', { tenantId: 'tenant-2' });

      expect(result.tenant?.id).toBe('tenant-2');
      expect(result.tenant?.name).toBe('Beta Corp');
      expect(mockPermissions.getPermissionsAsStrings).toHaveBeenCalledWith('user-1', 'tenant-2');
    });

    it.each([
      ['without an organization', undefined],
      ['when the person is not in the named organization', { tenantId: 'nonexistent-tenant' }],
    ])('shows no organization, team or permission, never those of another one, %s (ALY-331 BR-02)', async (_name, options) => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());

      const result = await service.getProfile('user-1', options);

      expect(result.tenant).toBeUndefined();
      expect(result.teams).toEqual([]);
      expect(result.permissions).toEqual([]);
    });

    it('lists the available organizations by name when asked, and nothing about them otherwise (ALY-331 AC-08, AC-13)', async () => {
      const row = (id: string, name: string, status = 'active', tenantStatus = 'active') => ({
        status,
        tenant: { id, name, status: tenantStatus, type: 'enterprise', mfa_required: false, plan: null },
      });
      mockPrisma.user.findUnique.mockResolvedValue(
        createMockUser({
          tenant_users: [
            row('t-z', 'Zebra'),
            row('t-a', 'acme', 'active', 'trial'),
            row('t-a', 'acme', 'active', 'trial'),
            row('t-off', 'Deactivated', 'suspended'),
            row('t-gone', 'Removed', 'inactive'),
            row('t-new', 'Invited', 'invited'),
            row('t-closed', 'Closed', 'active', 'cancelled'),
          ],
        }),
      );

      const asked = await service.getProfile('user-1', { tenantId: 't-z', withOrganizations: true });
      expect(asked.organizations).toEqual([{ id: 't-a', name: 'acme' }, { id: 't-z', name: 'Zebra' }]);

      const notAsked = await service.getProfile('user-1', { tenantId: 't-z' });
      expect(notAsked).not.toHaveProperty('organizations');
      expect(JSON.stringify(notAsked)).not.toContain('acme');
    });

    it('requires the exact active tenant and never contacts Supabase for an MCP profile', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabase.listMfaFactors.mockRejectedValue(new Error('Supabase unavailable'));

      const result = await service.getProfile('user-1', {
        tenantId: 'tenant-1',
        identityMode: 'mcp',
      });

      expect(result.tenant?.id).toBe('tenant-1');
      expect(result).not.toHaveProperty('mfaEnrolled');
      expect(mockSupabase.listMfaFactors).not.toHaveBeenCalled();
    });

    it('rejects an MCP profile tenant mismatch instead of falling back to another membership', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());

      await expect(service.getProfile('user-1', {
        tenantId: 'tenant-other',
        identityMode: 'mcp',
      })).rejects.toMatchObject({
        status: 403,
        response: { code: 'MCP_FORBIDDEN' },
      });
    });

    it('preserves MCP authorization unavailability when profile permission lookup fails', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());
      mockPermissions.getPermissionsAsStrings.mockRejectedValue(new Error('database unavailable'));

      await expect(service.getProfile('user-1', {
        tenantId: 'tenant-1',
        identityMode: 'mcp',
      })).rejects.toMatchObject({
        status: 503,
        response: { code: 'MCP_AUTH_UNAVAILABLE' },
      });
    });

    describe('MCP 503 catch-all logging', () => {
      const CANARY = 'PROFILE_CANARY_DO_NOT_LOG';
      let log: jest.SpyInstance;
      beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
      afterEach(() => log.mockRestore());

      it('logs one sanitized error line with the request id, site and countable event before the MCP 503', async () => {
        mockPrisma.user.findUnique.mockResolvedValue(createMockUser());
        mockPermissions.getPermissionsAsStrings.mockRejectedValue(
          new Error(`database unavailable Bearer ${CANARY} refresh_token=${CANARY}`),
        );

        await expect(service.getProfile('user-1', {
          tenantId: 'tenant-1',
          identityMode: 'mcp',
          requestId: 'req-profile-1',
        })).rejects.toMatchObject({ status: 503, response: { code: 'MCP_AUTH_UNAVAILABLE' } });

        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0][0]).toMatchObject({
          level: 'ERROR',
          requestId: 'req-profile-1',
          error: { name: 'Error', message: expect.stringContaining('database unavailable') },
          data: {
            event: 'mcp_auth.unavailable',
            service: 'allye-api',
            site: 'profile.get_profile_mcp',
            causeClass: 'Error',
          },
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain(CANARY);
      });

      it('does not emit the MCP event for a web profile failure or an MCP pass-through denial', async () => {
        mockPrisma.user.findUnique.mockRejectedValueOnce(new Error('db down'));
        await expect(service.getProfile('user-1', { requestId: 'req-web' })).rejects.toThrow(InternalServerErrorException);

        mockPrisma.user.findUnique.mockResolvedValueOnce(null);
        await expect(service.getProfile('user-1', { tenantId: 'tenant-1', identityMode: 'mcp', requestId: 'req-nf' }))
          .rejects.toMatchObject({ status: 401, response: { code: 'MCP_GRANT_INVALID' } });

        expect(log.mock.calls.filter(([entry]) => entry?.data?.event === 'mcp_auth.unavailable')).toHaveLength(0);
      });
    });

    // ALY-172 AC-03/AC-07: a legacy includeDocuments option is ignored; the key set is pinned
    it('keeps the profile key set and ignores a legacy includeDocuments option', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());

      const plain = await service.getProfile('user-1');
      const legacy = await service.getProfile('user-1', { includeDocuments: true } as never);

      const keys = ['authProviders', 'hasPassword', 'mfaEnrolled','permissions', 'settings', 'team', 'teams', 'tenant', 'termsAcceptanceRequired', 'termsVersions', 'user'];
      expect(Object.keys(plain).sort()).toEqual(keys);
      expect(Object.keys(legacy).sort()).toEqual(keys);
      expect(legacy).not.toHaveProperty('coreDocuments');
      expect(legacy).not.toHaveProperty('userDocuments');
    });

    it('should return empty permissions and teams when no tenant_users', async () => {
      const user = createMockUser({ tenant_users: [] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1');

      expect(result.tenant).toBeUndefined();
      expect(result.permissions).toEqual([]);
      expect(result.teams).toEqual([]);
    });

    it('should filter teams by tenant scope', async () => {
      const user = createMockUser({
        team_members: [
          {
            role: 'member',
            team: { id: 'team-1', name: 'Dev', description: 'Dev', prefix: 'DEV', tenant_id: 'tenant-1', deleted_at: null },
          },
          {
            role: 'admin',
            team: { id: 'team-other', name: 'Other', description: 'Other', prefix: 'OTH', tenant_id: 'other-tenant', deleted_at: null },
          },
        ],
      });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1', { tenantId: 'tenant-1' });

      expect(result.teams).toHaveLength(1);
      expect(result.teams[0].id).toBe('team-1');
    });

    it('should set mfaEnrolled=true when user has verified TOTP factor', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabase.listMfaFactors.mockResolvedValue({
        factors: [{ factor_type: 'totp', status: 'verified' }],
      });

      const result = await service.getProfile('user-1');

      expect(result.mfaEnrolled).toBe(true);
    });

    it('should set mfaEnrolled=false when TOTP factor is not verified', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabase.listMfaFactors.mockResolvedValue({
        factors: [{ factor_type: 'totp', status: 'unverified' }],
      });

      const result = await service.getProfile('user-1');

      expect(result.mfaEnrolled).toBe(false);
    });

    it('should handle MFA check failure silently', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabase.listMfaFactors.mockRejectedValue(new Error('Supabase error'));

      const result = await service.getProfile('user-1');

      expect(result.mfaEnrolled).toBe(false);
    });

    it('should return a stored v2 theme id verbatim', async () => {
      const user = createMockUser({ settings: { theme: 'catppuccinlatte' } });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1');

      expect(result.settings.theme).toBe('catppuccinlatte');
    });

    it('should return default theme=system when no settings', async () => {
      const user = createMockUser({ settings: null });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1');

      expect(result.settings.theme).toBe('system');
    });

    it('should handle tenant without plan', async () => {
      const user = createMockUser();
      (user.tenant_users[0].tenant as any).plan = null;
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1');

      expect(result.tenant?.plan).toBeUndefined();
    });

    it('should return undefined team when no scoped team members', async () => {
      const user = createMockUser({ team_members: [] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      const result = await service.getProfile('user-1');

      expect(result.team).toBeUndefined();
    });

    it('should wrap unexpected errors as InternalServerErrorException', async () => {
      mockPrisma.user.findUnique.mockRejectedValue(new Error('DB crash'));

      await expect(service.getProfile('user-1')).rejects.toThrow(InternalServerErrorException);
    });
  });

  // ── updateProfile ──────────────────────────────────────────────────
  describe('updateProfile()', () => {
    it('should update user name and sync to Supabase', async () => {
      const user = createMockUser();
      const updatedUser = { ...user, name: 'Jane Doe', updated_at: new Date() };
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockPrisma.user.update.mockResolvedValue(updatedUser);

      const result = await service.updateProfile('user-1', { name: 'Jane Doe' });

      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          data: expect.objectContaining({ name: 'Jane Doe' }),
        }),
      );
      expect(mockSupabase.updateUserProfile).toHaveBeenCalledWith('user-1', { name: 'Jane Doe' });
      expect(result.user.name).toBe('Jane Doe');
    });

    it('should update metadata without calling Supabase', async () => {
      const user = createMockUser();
      const updatedUser = { ...user, metadata: '{"key":"val"}', updated_at: new Date() };
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockPrisma.user.update.mockResolvedValue(updatedUser);

      const result = await service.updateProfile('user-1', { metadata: '{"key":"val"}' });

      expect(mockSupabase.updateUserProfile).not.toHaveBeenCalled();
      expect(result.user.metadata).toBe('{"key":"val"}');
    });

    it('should throw NotFoundException when user not found', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.updateProfile('user-1', { name: 'Test' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should wrap unexpected errors as InternalServerErrorException', async () => {
      mockPrisma.user.findUnique.mockRejectedValue(new Error('DB crash'));

      await expect(
        service.updateProfile('user-1', { name: 'Test' }),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  // ── updateLanguage ─────────────────────────────────────────────────
  describe('updateLanguage()', () => {
    it('should update language and return success', async () => {
      const user = createMockUser();
      const updatedUser = { ...user, language: SupportedLanguage.PT_BR, updated_at: new Date() };
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockPrisma.user.update.mockResolvedValue(updatedUser);

      const result = await service.updateLanguage('user-1', { language: SupportedLanguage.PT_BR });

      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-1' },
          data: expect.objectContaining({ language: SupportedLanguage.PT_BR }),
        }),
      );
      expect(result.user.language).toBe(SupportedLanguage.PT_BR);
      expect(result.message).toBe('common.success');
    });

    it('should throw NotFoundException when user not found', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.updateLanguage('user-1', { language: SupportedLanguage.PT_BR }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should wrap unexpected errors as InternalServerErrorException', async () => {
      mockPrisma.user.findUnique.mockRejectedValue(new Error('DB crash'));

      await expect(
        service.updateLanguage('user-1', { language: SupportedLanguage.PT_BR }),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });
});
