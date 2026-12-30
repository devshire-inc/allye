import {
  Controller,
  Get,
  Patch,
  Put,
  Body,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { UserSettingsService } from "./user-settings.service.js";
import { UpdateUserSettingsDto } from "./dto/update-user-settings.dto.js";
import { UpdateDefaultTeamDto } from "./dto/update-default-team.dto.js";

@ApiTags("user-settings")
@Controller("user-settings")
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class UserSettingsController {
  constructor(private readonly userSettingsService: UserSettingsService) {}

  @Get()
  @ApiOperation({ summary: "Get current user settings" })
  @ApiResponse({ status: 200, description: "User settings" })
  async get(@Request() req: any) {
    const settings = await this.userSettingsService.getOrCreate(
      req.user.userId,
    );
    return { theme: settings.theme, detailedLive: settings.detailed_live };
  }

  @Patch()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Update current user settings" })
  @ApiResponse({ status: 200, description: "Settings updated" })
  async update(@Body() dto: UpdateUserSettingsDto, @Request() req: any) {
    const settings = await this.userSettingsService.update(
      req.user.userId,
      dto,
    );
    return { theme: settings.theme, detailedLive: settings.detailed_live };
  }

  @Get("default-team")
  @ApiOperation({ summary: "Get the caller's default team in the current tenant" })
  @ApiResponse({ status: 200, description: "{ team: { id, name, prefix } | null }" })
  async getDefaultTeam(@Request() req: any) {
    return this.userSettingsService.getDefaultTeam(this.tenantContext(req));
  }

  @Put("default-team")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Set (or clear with null) the caller's default team in the current tenant" })
  @ApiResponse({ status: 200, description: "{ team: { id, name, prefix } | null }" })
  @ApiResponse({ status: 400, description: "Invalid team_id" })
  @ApiResponse({ status: 403, description: "TEAM_NOT_MEMBER: not one of the caller's teams in this tenant" })
  async setDefaultTeam(@Body() dto: UpdateDefaultTeamDto, @Request() req: any) {
    return this.userSettingsService.setDefaultTeam(this.tenantContext(req), dto.team_id);
  }

  private tenantContext(req: any) {
    return {
      userId: req.user.userId,
      tenantId: req.user.tenantId ?? null,
      teamIds: Array.isArray(req.user.teamIds) ? req.user.teamIds : [],
    };
  }
}
