import type { ExecutionContext, HttpException } from '@nestjs/common';
import { BillingController } from '../../../../modules/billing/billing.controller.js';
import { BillingSessionGuard } from '../../../../modules/billing/billing-session.guard.js';

/** ALY-380 AC-07, AC-17. AuthGuard has run before: it refuses a person with a second factor and no recent code. */
describe('BillingSessionGuard', () => {
  const guard = new BillingSessionGuard();
  const hoursAgo = (hours: number) => Date.now() - hours * 3_600_000;
  const check = (handler: keyof BillingController, user: Record<string, unknown> | undefined) => {
    const context = { getHandler: () => BillingController.prototype[handler], getClass: () => BillingController, switchToHttp: () => ({ getRequest: () => ({ user }) }) };
    try {
      return guard.canActivate(context as unknown as ExecutionContext);
    } catch (error) {
      return [(error as HttpException).getStatus(), ((error as HttpException).getResponse() as { code: string }).code];
    }
  };
  const session = (authTime: unknown, mfaVerifiedAt?: string) => ({ principal: 'jwt', authTime, mfaVerifiedAt, anyTenantMfaRequired: false });

  it.each(['pat', 'delegation', 'hook', 'execution', undefined])('refuses the credential %s on every route, reading included', (principal) => {
    const routes = Object.getOwnPropertyNames(BillingController.prototype).filter((name) => name !== 'constructor') as Array<keyof BillingController>;
    expect(routes).toHaveLength(7);
    for (const route of routes) expect(check(route, { principal, authTime: hoursAgo(0) / 1000 })).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);
    expect(check('read', undefined)).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);
  });

  it.each(['change', 'portal'] as const)('%s needs a sign-in or a confirmation of the last 2 hours', (route) => {
    expect(check(route, session(hoursAgo(1.99) / 1000))).toBe(true);
    for (const authTime of [hoursAgo(2.01) / 1000, hoursAgo(-0.1) / 1000, undefined, '5', Number.NaN]) expect(check(route, session(authTime))).toEqual([403, 'SUDO_REQUIRED']);
  });

  it('takes a recent code of the second factor in the place of the sign-in', () => {
    const old = hoursAgo(30) / 1000;
    expect(check('change', session(old, new Date(hoursAgo(1)).toISOString()))).toBe(true);
    expect(check('change', session(old, new Date(hoursAgo(3)).toISOString()))).toEqual([403, 'SUDO_REQUIRED']);
  });

  it('asks for no confirmation on the other routes', () => {
    for (const route of ['read', 'checkout', 'preview', 'moveToFree', 'refresh'] as const) expect(check(route, session(hoursAgo(50) / 1000))).toBe(true);
  });
});
