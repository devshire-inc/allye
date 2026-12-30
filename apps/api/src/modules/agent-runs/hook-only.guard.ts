import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { hookCredentialRequired } from "../../access/hook-credentials/hook-errors.js";

/**
 * ALY-201 D-10: the ingest accepts only a verified hook principal. AuthGuard runs first and, for an accepted hook
 * bearer, leaves `req.user` as the hook user; a JWT, PAT or any other principal is refused here with
 * 403 HOOK_CREDENTIAL_REQUIRED. The principal marker is set only by the global HookCredentialGuard, never from input.
 */
@Injectable()
export class HookOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<{ user?: { principal?: unknown; isHookCredential?: unknown } }>().user;
    if (user?.principal === "hook" && user.isHookCredential === true) return true;
    throw hookCredentialRequired();
  }
}
