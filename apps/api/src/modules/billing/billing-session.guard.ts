import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { isSudoRoute, stepUpRefusal, SUDO_WINDOW_MS, type StepUpSubject } from "../../access/permissions/step-up.js";

/**
 * Billing takes only a signed-in web session (ALY-380 D-42); AuthGuard runs before it. An access token is refused here too, because the
 * table of token scopes refuses nothing in log mode or for an old token without scopes.
 *
 * On a route with @RequireSudo() it also closes what that lets pass: a person without a second factor must have signed in, or confirmed a
 * mailed code, in the same two hours. A refresh of the session does not renew that time.
 */
@Injectable()
export class BillingSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest<{ user?: StepUpSubject & { authTime?: unknown } }>();
    if (user?.principal !== "jwt") {
      throw new ForbiddenException({ code: "INTERACTIVE_SESSION_REQUIRED", message: "Billing is only available in a signed-in web session." });
    }
    if (isSudoRoute(context.getHandler(), context.getClass()) && !hasRecentCode(user) && !isRecent(user.authTime)) {
      throw new ForbiddenException({ code: "SUDO_REQUIRED", message: "Confirm that it is you to continue." });
    }
    return true;
  }
}

/** A code of the second factor in the window. Without `hasSecondFactor` the rule skips nobody. */
const hasRecentCode = (user: StepUpSubject): boolean => stepUpRefusal({ ...user, hasSecondFactor: undefined }, null) === null;

/** `auth_time` in seconds; missing, or in the future, is not recent. */
function isRecent(authTime: unknown): boolean {
  if (typeof authTime !== "number" || !Number.isFinite(authTime)) return false;
  const age = Date.now() - authTime * 1000;
  return age >= 0 && age <= SUDO_WINDOW_MS;
}
