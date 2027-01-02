import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Observable, from, switchMap } from 'rxjs';
import { PrismaService } from '../../../database/prisma.service.js';
import { teamSelectionRequired } from '../team-selection-required.js';

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

// Endpoints that must work without a team (e.g., the endpoint to SET the team)
// Also includes user-scoped endpoints that don't require team context.
// Each entry is a segment prefix matched with segment equality on routeSegments()
// (the /api prefix and query string are stripped); never a substring match (ALY-222 AC-06).
const EXEMPT_SEGMENT_PREFIXES: readonly (readonly string[])[] = [
  ['auth', 'switch-team'],
  ['auth', 'switch-organization'],
  ['auth', 'accept-invite', 'join'],
  ['auth', 'profile'],
  ['todo-items'],
  ['memories'],
  ['user-settings'],
  // Account deletion and export act on the verified user only and ignore X-Team-Id (ALY-245; team-header class IGNORES).
  ['account'],
  // Billing is of the organization of the session and ignores X-Team-Id (ALY-380; team-header class IGNORES).
  ['billing'],
  // Kept exempt explicitly: it was exempt only by an accidental `/memories` substring match (ALY-222 D-04).
  ['embeddings', 'index', 'memories'],
];

// Project entities whose target implies the team (BR-09). The team is derived
// from the stored entity downstream, so no team selection is needed.
const PROJECT_ENTITY_ROOTS = new Set(['epics', 'specs', 'tasks']);
const PROJECT_IMPLIED_COMMENT_TARGETS = new Set(['project', 'epic', 'spec', 'task']);
const COMMENT_SUB_ACTIONS = new Set(['resolve', 'unresolve', 'reactions']);

/**
 * Path segments without the /api prefix, query string or empty segments. Express
 * routing is case-insensitive, so only the root segment is lowercased for matching
 * (ids are never lowercased); sub-action names are compared with `lower()`.
 */
function routeSegments(req: { path?: string; url?: string }): string[] {
  const path = (req.path || req.url || '')
    .split('?')[0]
    .replace(/^\/api(?=\/)/i, '');
  const segments = path.split('/').filter(Boolean);
  if (segments.length > 0) segments[0] = segments[0].toLowerCase();
  return segments;
}

function isExemptPath(req: { path?: string; url?: string }): boolean {
  const segments = routeSegments(req);
  return EXEMPT_SEGMENT_PREFIXES.some((prefix) =>
    prefix.every((expected, i) => (i === 0 ? segments[i] === expected : lower(segments[i]) === expected)),
  );
}

function lower(segment: string | undefined): string {
  return (segment ?? '').toLowerCase();
}

/** POST /project-apps/resolve: exempt regardless of the kill switch (BR-10, D-27). */
function isProjectAppResolveRoute(req: { path?: string; url?: string; method: string }): boolean {
  const segments = routeSegments(req);
  return (
    req.method === 'POST' &&
    segments.length === 2 &&
    segments[0] === 'project-apps' &&
    lower(segments[1]) === 'resolve'
  );
}

/**
 * Exactly POST /skills/validate, POST /skills/:id/releases/:rid/compatibility and
 * POST /skills/:id/releases/:rid/artifact/compatibility (BR-06, D-05). Downstream
 * handlers authorize by membership, so no team selection is needed. Other methods,
 * extra/fewer segments and /skills/:id/distributions/results stay gated.
 */
function isSkillValidationRoute(req: { path?: string; url?: string; method: string }): boolean {
  if (req.method !== 'POST') return false;
  const segments = routeSegments(req);
  if (segments[0] !== 'skills') return false;
  if (segments.length === 2) return lower(segments[1]) === 'validate';
  if (lower(segments[2]) !== 'releases') return false;
  if (segments.length === 5) return lower(segments[4]) === 'compatibility';
  if (segments.length === 6) {
    return lower(segments[4]) === 'artifact' && lower(segments[5]) === 'compatibility';
  }
  return false;
}

/**
 * Knowledge base (ALY-42, D-18): every /kb route is exempt from team selection. Spaces are tenant
 * or personal and project spaces are authorized by project membership inside the kb policy, never
 * by the active team. Matches the `kb` PATH SEGMENT only (after the /api prefix, query excluded):
 * /api/kb and /api/kb/pages yes; /api/kbx, /api/skills/kb-foo and `?next=/kb` no.
 */
function isKbRoute(req: { path?: string; url?: string }): boolean {
  return routeSegments(req)[0] === 'kb';
}

const MEMBER_INSTALL_REQUEST_ACTIONS = new Set(['request', 'update']);
const MEMBER_INSTALL_EXECUTION_ACTIONS = new Set(['execution-context', 'preflight', 'complete', 'fail']);

/**
 * Exactly POST /skills/:id/distributions/{request,update} and
 * POST /skills/:id/distributions/:did/{execution-context,preflight,complete,fail}
 * (D-10, D-15). The service authorizes them with INSTALL (view access) and binds
 * rows to their requester, so no team selection is needed. Export, rollback,
 * remove and results stay gated (NFR-01).
 */
function isSkillMemberInstallRoute(req: { path?: string; url?: string; method: string }): boolean {
  if (req.method !== 'POST') return false;
  const segments = routeSegments(req);
  if (segments[0] !== 'skills' || lower(segments[2]) !== 'distributions') return false;
  if (segments.length === 4) return MEMBER_INSTALL_REQUEST_ACTIONS.has(lower(segments[3]));
  if (segments.length === 5) return MEMBER_INSTALL_EXECUTION_ACTIONS.has(lower(segments[4]));
  return false;
}

/** /projects/:id/**, /epics/**, /specs/** and /tasks/** (not POST /projects itself). */
function isProjectEntityRoute(segments: string[]): boolean {
  if (segments.length === 0) return false;
  if (segments[0] === 'projects') return segments.length >= 2;
  return PROJECT_ENTITY_ROOTS.has(segments[0]);
}

/** Comment id when the route mutates an existing comment, otherwise null. */
function commentMutationId(method: string, segments: string[]): string | null {
  if (segments[0] !== 'comments') return null;
  if (segments.length === 2 && (method === 'PATCH' || method === 'DELETE')) return segments[1];
  if (segments.length === 3 && method === 'POST' && COMMENT_SUB_ACTIONS.has(lower(segments[2]))) {
    return segments[1];
  }
  return null;
}

function isUserScopedOAuthGrantRoute(req: { path?: string; url?: string; method: string }): boolean {
  const path = (req.path || req.url || '')
    .split('?')[0]
    .replace(/^\/api(?=\/)/, '');
  const segments = path.split('/').filter(Boolean);
  if (segments[0] !== 'oauth' || segments[1] !== 'grants') return false;
  return (
    (req.method === 'GET' && segments.length === 2) ||
    (req.method === 'DELETE' && segments.length === 3)
  );
}

/**
 * Exactly POST /hook-pairings and DELETE /hook-credentials/:id (ALY-193 D-28): both are scoped to the verified
 * user, and the MCP sends X-Team-Id only when a tool passes a team. The DELETE matches any single id segment:
 * interceptors run before ParseUUIDPipe, so a malformed id must reach the pipe's 400 instead of a 422 (AC-15).
 * The exchange, the list and every other method or shape stay behind the gate.
 */
function isUserScopedHookCredentialRoute(req: { path?: string; url?: string; method: string }): boolean {
  const segments = routeSegments(req);
  if (req.method === 'POST') return segments.length === 1 && segments[0] === 'hook-pairings';
  if (req.method === 'DELETE') {
    return segments.length === 2 && segments[0] === 'hook-credentials';
  }
  return false;
}

/**
 * Exactly POST /agent-runs/events (ALY-201 D-11, AC-08): the hook principal has no team and the ingest ignores
 * X-Team-Id, so a multi-team user posts with or without it. Every other shape stays behind the gate.
 */
function isAgentRunsIngestRoute(req: { path?: string; url?: string; method: string }): boolean {
  if (req.method !== 'POST') return false;
  const segments = routeSegments(req);
  return segments.length === 2 && segments[0] === 'agent-runs' && lower(segments[1]) === 'events';
}

/**
 * Exactly POST /live/requests and POST /live/requests/:id/{ack,cancel} (ALY-268.3/4): the plugin's hook principal has no team and the open ignores X-Team-Id.
 * Every other method or shape stays behind the gate.
 */
function isLiveRequestOpenRoute(req: { path?: string; url?: string; method: string }): boolean {
  if (req.method !== 'POST') return false;
  const segments = routeSegments(req);
  if (segments.length === 2) return lower(segments[0]) === 'live' && lower(segments[1]) === 'requests';
  // POST /live/requests/:id/ack and /cancel (ALY-268.4): same hook principal, same exact shapes; /decision (ALY-268.6) is the owner's own request, addressed by its id, so the team header is not needed either.
  return segments.length === 4 && lower(segments[0]) === 'live' && lower(segments[1]) === 'requests' && ['ack', 'cancel', 'decision'].includes(lower(segments[3]));
}

/**
 * Exactly POST and DELETE /live/push/subscriptions (ALY-268.9): the owner's own browser subscription is bound to the user, never to a
 * team, and the routes ignore X-Team-Id, so a multi-team user registers with or without it. Every other shape stays behind the gate.
 */
function isLivePushSubscriptionRoute(req: { path?: string; url?: string; method: string }): boolean {
  if (req.method !== 'POST' && req.method !== 'DELETE') return false;
  const segments = routeSegments(req);
  return segments.length === 3 && lower(segments[0]) === 'live' && lower(segments[1]) === 'push' && lower(segments[2]) === 'subscriptions';
}

/**
 * Global interceptor that blocks write operations for multi-team users
 * who haven't specified which team to use (via X-Team-Id header).
 *
 * - 1 team  → AuthGuard auto-resolves, no action needed
 * - N teams + X-Team-Id header → works normally
 * - N teams + no header + GET → allowed (reads are cross-team)
 * - N teams + no header + POST/PATCH/PUT/DELETE → 422 with team list (id + name)
 */
@Injectable()
export class TeamRequiredInterceptor implements NestInterceptor {
  private readonly logger = new Logger(TeamRequiredInterceptor.name);

  constructor(private readonly prisma: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;

    // No user (public route) — skip
    if (!user) return next.handle();

    // OAuth grant management is scoped to the verified web identity, never to
    // the currently selected team. Keep this exemption exact so no other OAuth
    // route bypasses team selection.
    if (isUserScopedOAuthGrantRoute(req)) return next.handle();

    // Hook pairing start and device revoke are user-scoped (exact, D-28).
    if (isUserScopedHookCredentialRoute(req)) return next.handle();
    if (isAgentRunsIngestRoute(req)) return next.handle();
    if (isLiveRequestOpenRoute(req)) return next.handle();
    if (isLivePushSubscriptionRoute(req)) return next.handle();

    // Resolve is membership-filtered downstream and never needs a team.
    if (isProjectAppResolveRoute(req)) return next.handle();

    // Skill validation/compatibility checks are membership-authorized downstream.
    if (isSkillValidationRoute(req)) return next.handle();

    // Member install routes are INSTALL-authorized and requester-bound downstream.
    if (isSkillMemberInstallRoute(req)) return next.handle();

    // The knowledge base authorizes by space policy, not by the selected team (exact /kb segment).
    if (isKbRoute(req)) return next.handle();

    // Only care about write operations
    if (!WRITE_METHODS.has(req.method)) return next.handle();

    // Allow endpoints that must work without a team selected
    if (isExemptPath(req)) return next.handle();

    return from(this.assertTeamContext(req, user)).pipe(
      switchMap(() => next.handle()),
    );
  }

  private async assertTeamContext(req: any, user: any): Promise<void> {
    if (await this.skillWriteMayOmitTeam(req)) return;
    if (user.teamId) return;

    const teamIds: string[] = user.teamIds || [];
    if (teamIds.length <= 1) return;

    if (await this.entityImpliesTeam(req, user)) return;

    const segments = routeSegments(req);
    this.logger.log({
      event: 'team_selection_required',
      method: req.method,
      route: `/${segments.join('/')}`,
    });
    throw await this.buildTeamSelectionError(teamIds);
  }

  /**
   * BR-09: writes whose target implies the team never need a selected team.
   * Comment mutations inspect the stored comment (tenant-scoped). A missing
   * comment passes so the service answers 404, the same as for another team's
   * project-entity comment; a document-target comment still needs a team.
   */
  private async entityImpliesTeam(req: any, user: any): Promise<boolean> {
    const segments = routeSegments(req);
    if (isProjectEntityRoute(segments)) return true;

    // POST /projects with a body team_id: ProjectsService decides (member → create,
    // non-member → 403 TEAM_NOT_MEMBER). Without one it still needs a selection (AC-04).
    if (req.method === 'POST' && segments.length === 1 && segments[0] === 'projects') {
      const teamId = req.body?.team_id;
      return typeof teamId === 'string' && teamId.length > 0;
    }

    if (segments[0] !== 'comments') return false;
    if (req.method === 'POST' && segments.length === 1) {
      return PROJECT_IMPLIED_COMMENT_TARGETS.has(req.body?.entity_type);
    }

    const commentId = commentMutationId(req.method, segments);
    if (!commentId || !user.tenantId) return false;
    const comment = await this.prisma.comment.findFirst({
      where: { id: commentId, tenant_id: user.tenantId },
      select: { entity_type: true },
    });
    return !comment || PROJECT_IMPLIED_COMMENT_TARGETS.has(comment.entity_type);
  }

  /**
   * Only targetable skill operations may omit a selected team. Resource
   * mutations still inspect the persisted skill, while correlation routes are
   * deliberately left behind the normal team gate until they have a dedicated
   * authorization contract.
   */
  private async skillWriteMayOmitTeam(req: any): Promise<boolean> {
    const path = (req.path || req.url || '').split('?')[0].replace(/^\/api(?=\/)/, '');
    const segments = path.split('/').filter(Boolean);
    if (segments[0] !== 'skills') return false;

    const method = req.method;
    const bodyScope = req.body?.scope;
    if (method === 'POST' && (segments.length === 1 || (segments.length === 2 && segments[1] === 'import'))) {
      return bodyScope !== 'team';
    }
    if (method === 'POST' && segments.length === 3 && segments[2] === 'fork') {
      return bodyScope !== 'team';
    }

    const resourceMutation =
      (method === 'PATCH' && segments.length === 2) ||
      (method === 'DELETE' && segments.length === 2) ||
      (method === 'POST' &&
        (
          (segments.length === 3 && ['rate', 'install', 'trash'].includes(segments[2])) ||
          (
            segments.length === 5 &&
            segments[2] === 'revisions' &&
            segments[4] === 'restore'
          )
        ));
    if (!resourceMutation) return false;

    const skill = await this.prisma.skill.findUnique({
      where: { id: segments[1] },
      select: { scope: true, tenant_id: true, team_id: true },
    });
    if (!skill) return true;
    return skill.scope !== 'team';
  }

  private async buildTeamSelectionError(teamIds: string[]): Promise<HttpException> {
    const teams = await this.prisma.team.findMany({
      where: { id: { in: teamIds } },
      select: { id: true, name: true, prefix: true },
    });

    return new HttpException(
      { statusCode: HttpStatus.UNPROCESSABLE_ENTITY, ...teamSelectionRequired(teams, 'header') },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
