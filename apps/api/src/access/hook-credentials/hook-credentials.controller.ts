import { Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "../permissions/guards/auth.guard.js";
import { HookCredentialsService } from "./hook-credentials.service.js";

/**
 * Settings → Devices (ALY-193 D-06): list and revoke the caller's hook credentials across organizations.
 * Interactive web session only (D-22); neither route is MCP-delegated nor hook-allowlisted; no step-up (D-15).
 */
@ApiTags("hook-credentials")
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller("hook-credentials")
export class HookCredentialsController {
  constructor(private readonly service: HookCredentialsService) {}

  @Get()
  @ApiOperation({ summary: "List the caller's paired devices in every organization (web session only)" })
  @ApiResponse({
    status: 200,
    description: "{items: [{id, deviceName, clientKind, clientName, tenantId, tenantName, createdAt, lastUsedAt, expiresAt}]}",
  })
  @ApiResponse({ status: 403, description: "INTERACTIVE_SESSION_REQUIRED, MCP_FORBIDDEN or HOOK_CREDENTIAL_ROUTE_FORBIDDEN" })
  list(@Request() req: any) {
    return this.service.list(req.user);
  }

  @Delete(":id")
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Revoke one of the caller's paired devices (web session only)" })
  @ApiResponse({ status: 204, description: "Revoked" })
  @ApiResponse({ status: 400, description: "Malformed id" })
  @ApiResponse({ status: 403, description: "INTERACTIVE_SESSION_REQUIRED, MCP_FORBIDDEN or HOOK_CREDENTIAL_ROUTE_FORBIDDEN" })
  @ApiResponse({ status: 404, description: "No unrevoked credential of the caller has this id" })
  async revoke(@Request() req: any, @Param("id", new ParseUUIDPipe()) id: string): Promise<void> {
    await this.service.revoke(req.user, id);
  }
}
