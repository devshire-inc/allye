import { Controller, Delete, Get } from '@nestjs/common';
import { RequireSudo } from '../../../../access/permissions/decorators/sudo.decorator.js';
import {
  hasVerifiedSecondFactor,
  isSudoRoute,
  stepUpRefusal,
  SUDO_DELEGATION_EXEMPT_ROUTES,
  SUDO_WINDOW_MS,
} from '../../../../access/permissions/step-up.js';

/**
 * ALY-192 BR-01, D-02, D-03: the pure step-up rule that replaced SudoGuard (its cases ported here). The clock is
 * an argument, so no wall-clock reads.
 */
const NOW = Date.UTC(2026, 9, 22, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const jwt = (fields: Record<string, unknown>) => ({ principal: 'jwt', anyTenantMfaRequired: true, ...fields });
const ROUTE = 'DELETE /api/teams/:id';

const SUDO_REQUIRED = { reason: 'sudo_required', code: 'SUDO_REQUIRED', message: 'Sudo verification required' };
const SUDO_EXPIRED = { reason: 'sudo_required', code: 'SUDO_REQUIRED', message: 'Sudo verification expired' };

@Controller('plain')
class PlainController {
  @Get() open() { return 1; }
  @Delete(':id') @RequireSudo() guarded() { return 1; }
}

@RequireSudo()
@Controller('whole')
class SudoClassController {
  @Delete(':id') any() { return 1; }
}

describe('isSudoRoute (raw @RequireSudo metadata, handler then class)', () => {
  it('is false without metadata and true with method-level metadata', () => {
    expect(isSudoRoute(PlainController.prototype.open, PlainController)).toBe(false);
    expect(isSudoRoute(PlainController.prototype.guarded, PlainController)).toBe(true);
  });

  it('is true with class-level metadata', () => {
    expect(isSudoRoute(SudoClassController.prototype.any, SudoClassController)).toBe(true);
  });

  it('is false for targets that cannot carry metadata', () => {
    expect(isSudoRoute(undefined, undefined)).toBe(false);
    expect(isSudoRoute({}, {})).toBe(false);
  });
});

describe('stepUpRefusal', () => {
  describe('JWT principal', () => {
    it('passes when neither a membership nor an own second factor asks for a code, with or without mfaVerifiedAt', () => {
      const free = { anyTenantMfaRequired: false, hasSecondFactor: false };
      expect(stepUpRefusal(jwt(free), ROUTE, NOW)).toBeNull();
      expect(stepUpRefusal(jwt({ ...free, mfaVerifiedAt: 'junk' }), ROUTE, NOW)).toBeNull();
    });

    it.each([
      ['true', true],
      ['not read yet', undefined],
    ])('an own second factor (%s) needs a recent code although no membership does (ALY-337 BR-03)', (_label, hasSecondFactor) => {
      const own = { anyTenantMfaRequired: false, hasSecondFactor };
      expect(stepUpRefusal(jwt(own), ROUTE, NOW)).toEqual(SUDO_REQUIRED);
      expect(stepUpRefusal(jwt({ ...own, mfaVerifiedAt: iso(NOW - SUDO_WINDOW_MS - 1) }), ROUTE, NOW)).toEqual(SUDO_EXPIRED);
      expect(stepUpRefusal(jwt({ ...own, mfaVerifiedAt: iso(NOW - SUDO_WINDOW_MS) }), ROUTE, NOW)).toBeNull();
    });

    it('requires step-up when any allowed membership requires MFA (anyTenantMfaRequired true)', () => {
      expect(stepUpRefusal(jwt({ anyTenantMfaRequired: true }), ROUTE, NOW)).toEqual(SUDO_REQUIRED);
      expect(stepUpRefusal(jwt({ anyTenantMfaRequired: true, mfaVerifiedAt: iso(NOW - 60_000) }), ROUTE, NOW)).toBeNull();
    });

    it('ignores the selected tenant: tenantMfaRequired false does not skip step-up', () => {
      expect(stepUpRefusal(jwt({ anyTenantMfaRequired: true, tenantMfaRequired: false }), ROUTE, NOW)).toEqual(SUDO_REQUIRED);
      expect(stepUpRefusal({ principal: 'jwt', tenantMfaRequired: false } as never, ROUTE, NOW)).toEqual(SUDO_REQUIRED);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a string', 'false'],
    ])('treats anyTenantMfaRequired %s as MFA-required (fail closed)', (_label, value) => {
      expect(stepUpRefusal(jwt({ anyTenantMfaRequired: value }), ROUTE, NOW)).toEqual(SUDO_REQUIRED);
      expect(stepUpRefusal(jwt({ anyTenantMfaRequired: value, mfaVerifiedAt: iso(NOW - 60_000) }), ROUTE, NOW)).toBeNull();
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['unparseable', 'not-a-date'],
      ['NaN', 'NaN'],
      ['a number', NOW],
      ['61 s in the future', iso(NOW + 61_000)],
      ['1 hour in the future', iso(NOW + 3_600_000)],
    ])('refuses an %s mfaVerifiedAt with SUDO_REQUIRED', (_label, value) => {
      expect(stepUpRefusal(jwt({ mfaVerifiedAt: value }), ROUTE, NOW)).toEqual(SUDO_REQUIRED);
    });

    it.each([
      ['now', 0],
      ['30 minutes ago', 30 * 60_000],
      ['2 hours - 10 s ago', SUDO_WINDOW_MS - 10_000],
      ['exactly 2 hours ago', SUDO_WINDOW_MS],
      ['60 s in the future (clock skew)', -60_000],
    ])('passes an mfaVerifiedAt %s', (_label, ageMs) => {
      expect(stepUpRefusal(jwt({ mfaVerifiedAt: iso(NOW - ageMs) }), ROUTE, NOW)).toBeNull();
    });

    it.each([
      ['2 hours + 1 ms', SUDO_WINDOW_MS + 1],
      ['3 hours', 3 * 3_600_000],
    ])('refuses an mfaVerifiedAt %s old as expired', (_label, ageMs) => {
      expect(stepUpRefusal(jwt({ mfaVerifiedAt: iso(NOW - ageMs) }), ROUTE, NOW)).toEqual(SUDO_EXPIRED);
    });
  });

  describe('PAT principal (D-02)', () => {
    it.each([true, false])('refuses with SUDO_PAT_FORBIDDEN whatever the tenant MFA (%s)', (anyTenantMfaRequired) => {
      expect(stepUpRefusal({ principal: 'pat', anyTenantMfaRequired, mfaVerifiedAt: iso(NOW) }, ROUTE, NOW)).toEqual({
        reason: 'sudo_pat_forbidden',
        code: 'SUDO_PAT_FORBIDDEN',
        message: 'This action needs an interactive session with MFA step-up; personal access tokens cannot perform it.',
      });
    });
  });

  describe('delegation principal (D-03)', () => {
    it('pins the exemption list', () => {
      expect(SUDO_DELEGATION_EXEMPT_ROUTES).toEqual(['DELETE /api/skills/:id']);
    });

    it('passes on an exempt route without step-up', () => {
      expect(stepUpRefusal({ principal: 'delegation' }, 'DELETE /api/skills/:id', NOW)).toBeNull();
    });

    it.each([ROUTE, 'GET /api/skills/:id', null])('refuses %s with SUDO_DELEGATION_FORBIDDEN', (route) => {
      expect(stepUpRefusal({ principal: 'delegation' }, route, NOW)).toMatchObject({
        reason: 'sudo_delegation_forbidden',
        code: 'SUDO_DELEGATION_FORBIDDEN',
      });
    });
  });

  describe('any other principal (default-deny)', () => {
    it.each([
      ['execution token', { principal: 'execution' }],
      ['unknown kind', { principal: 'hook' }],
      ['no principal, even with legacy JWT-looking fields', { anyTenantMfaRequired: false, mfaVerifiedAt: iso(NOW) }],
      ['no user', undefined],
    ])('refuses a(n) %s with INTERACTIVE_SESSION_REQUIRED', (_label, user) => {
      expect(stepUpRefusal(user, 'DELETE /api/skills/:id', NOW)).toEqual({
        reason: 'interactive_session_required',
        code: 'INTERACTIVE_SESSION_REQUIRED',
        message: 'Step-up needs a signed-in web session.',
      });
    });
  });
});

describe('hasVerifiedSecondFactor (ALY-337 BR-03, AC-07)', () => {
  it.each([
    ['no factor', [], false],
    ['an authenticator that was never confirmed', [{ factor_type: 'totp', status: 'unverified' }], false],
    ['a verified phone', [{ factor_type: 'phone', status: 'verified' }], false],
    ['a verified authenticator', [{ factor_type: 'totp', status: 'unverified' }, { factor_type: 'totp', status: 'verified' }], true],
  ])('%s', (_label, factors, expected) => {
    expect(hasVerifiedSecondFactor({ factors })).toBe(expected);
  });

  it.each([undefined, null, {}, { factors: null }])('an answer without a list (%j) is a failure, never "no factor"', (answer) => {
    expect(() => hasVerifiedSecondFactor(answer)).toThrow();
  });
});
