import { Body, Controller, HttpCode, HttpStatus, Post, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { RequireRead } from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { ProjectAppsResolveService } from "./project-apps-resolve.service.js";
import { buildProjectsContext } from "./shared/projects-request-context.js";
import { ResolveRepositoryDto } from "./dto/resolve-repository.dto.js";

/**
 * ALY-15 BR-10 / D-01 / D-13: resolves a repository URL to project, app and team. POST keeps the URL
 * out of access logs; the body's repository_url is redacted by the request loggers (AC-21).
 */
@Controller("project-apps")
@ApiTags("projects")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard)
export class ProjectAppsResolveController {
  constructor(private readonly resolveService: ProjectAppsResolveService) {}

  @Post("resolve")
  @HttpCode(HttpStatus.OK)
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Resolve a repository URL to its project, app and team (resolved | ambiguous | not_found)",
  })
  @ApiResponse({ status: 200, description: "{ repository_url, status, match, candidates }" })
  @ApiResponse({ status: 400, description: "INVALID_REPOSITORY_URL or VALIDATION_FAILED" })
  async resolve(@Body() dto: ResolveRepositoryDto, @Request() req: any) {
    const data = await this.resolveService.resolve(buildProjectsContext(req), dto.repository_url);
    return { statusCode: HttpStatus.OK, message: "Repository resolved", data };
  }
}
