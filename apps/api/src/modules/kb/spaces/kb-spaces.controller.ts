import { Controller, Get, Query, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbSpaceList } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbSpacesService } from "./kb-spaces.service.js";

/**
 * Spaces of the knowledge base. Route `GET /api/kb/spaces` of `KB_ROUTES.listSpaces` (delegated).
 *
 * Guard stack of the business controllers WITHOUT `Require*` / `TeamScoped` decorators (D-18): the
 * `documentation_items` permission is evaluated inside the policy, never as a route guard, so a
 * member without any module permission still reaches their personal space. Authorization is the
 * policy (`KbSpacesService.list` returns only readable spaces). The optional `team_id` query is
 * passed through untouched and validated by the service (ALY-155, `KbSpacesQuery`).
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbSpacesController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly spaces: KbSpacesService,
  ) {}

  @Get("spaces")
  @SecureByTenantId()
  @ApiOperation({ summary: "List the knowledge base spaces the caller can read, with capabilities" })
  @ApiQuery({
    name: "team_id",
    required: false,
    description:
      "Team UUID: keeps only that team's project spaces, none for a team the caller is not a member of. Company and personal spaces are unchanged. Never defaulted from the active team.",
    schema: { type: "string", format: "uuid" },
  })
  @ApiResponse({ status: 200, description: "Spaces (company, project, personal) the caller can read" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT (rule spaces.invalid_input): team_id is not a UUID or is repeated" })
  async list(@Request() req: any, @Query("team_id") teamId: unknown): Promise<KbSpaceList> {
    // `unknown`: the pipe hands a repeated parameter or an object over as is, for the service to reject.
    const principal = await this.principals.fromRequest(req);
    return { items: await this.spaces.list(principal, { teamId }) };
  }
}
