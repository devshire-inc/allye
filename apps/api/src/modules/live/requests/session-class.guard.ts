import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { LiveRequestError } from "./requests.errors.js";

/**
 * Who is calling a decision route (ALY-268.6, AC-07, D-15). The token classes the platform issues are the `req.user.principal`
 * values set by AuthGuard / HookCredentialGuard: `jwt` (a Supabase session of the web, desktop or mobile app), `delegation` (the
 * MCP server's OAuth delegation), `hook` (the paired plugin credential), `pat` (personal access token) and `execution` (execution
 * token). A CLI token, a device code and an API key do not exist as principals in this codebase (a device code is only the pairing
 * step that ends in a hook credential; an API key is not issued): anything else lands in `unknown` and is refused too. Only
 * `jwt` is a first-party interactive session; every other class gets interactive_session_required with its own message.
 */
export type LiveCallerClass = "interactive" | "delegation" | "hook" | "pat" | "execution" | "unknown";

export function classifyLiveCaller(user: Record<string, unknown> | undefined): LiveCallerClass {
  const principal = user?.principal;
  if (principal === "hook" || user?.isHookCredential === true) return "hook";
  if (principal === "delegation" || user?.isMcpDelegation === true) return "delegation";
  if (principal === "pat") return "pat";
  if (principal === "execution") return "execution";
  if (principal === "jwt") return "interactive";
  return "unknown";
}

const MESSAGES: Record<Exclude<LiveCallerClass, "interactive">, string> = {
  delegation: "A request cannot be answered through the MCP server; answer from a signed-in Allye session.",
  hook: "A paired device credential cannot answer a request; answer from a signed-in Allye session.",
  pat: "A personal access token cannot answer a request; answer from a signed-in Allye session.",
  execution: "An execution token cannot answer a request; answer from a signed-in Allye session.",
  unknown: "This credential cannot answer a request; answer from a signed-in Allye session.",
};

/** Throws interactive_session_required (403) for every class except the first-party interactive session. */
export function assertInteractiveSession(user: Record<string, unknown> | undefined): void {
  const klass = classifyLiveCaller(user);
  if (klass === "interactive") return;
  throw new LiveRequestError("interactive_session_required", { message: MESSAGES[klass] });
}

@Injectable()
export class LiveInteractiveSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    assertInteractiveSession(context.switchToHttp().getRequest<{ user?: Record<string, unknown> }>().user);
    return true;
  }
}
