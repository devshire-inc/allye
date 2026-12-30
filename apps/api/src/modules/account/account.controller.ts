import { Body, Controller, Delete, HttpCode, Post, Request, StreamableFile, UseFilters, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { LoggerService } from "../../common/logging/logger.service.js";
import { RequireFreshReauth } from "../../access/permissions/decorators/fresh-reauth.decorator.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import type { AccountCleanupStatus } from "./account-cleanup.service.js";
import { AccountExportService } from "./account-export.service.js";
import { AccountService } from "./account.service.js";
import { DeleteAccountDto } from "./dto/delete-account.dto.js";
import { ExportRateLimitFilter } from "./export-rate-limit.filter.js";

@ApiTags("account")
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller("account")
export class AccountController {
  constructor(
    private readonly account: AccountService,
    private readonly exporter: AccountExportService,
  ) {}

  /**
   * Self-service account deletion (ALY-245 D-90). No @Auditable on purpose: the audit interceptor is opt-in, so this
   * request writes no audit row (which would carry ip and user agent after the scrub).
   */
  @Delete()
  @HttpCode(200)
  @RequireFreshReauth()
  @Throttle({ default: { limit: 3, ttl: 60 * 60 * 1000 } })
  @ApiOperation({ summary: "Delete my account and personal data (requires a fresh re-authentication)" })
  async deleteAccount(@Body() dto: DeleteAccountDto, @Request() req: any): Promise<{ status: AccountCleanupStatus }> {
    return this.account.deleteAccount(req.user.userId, dto.confirmEmail);
  }

  /**
   * Synchronous personal data export (ALY-245.6, D-94): one JSON document streamed as an attachment. Not @Auditable
   * (no ip / user agent row). A fourth call within the hour answers the specific 429 of ExportRateLimitFilter.
   */
  @Post("export")
  @HttpCode(200)
  @RequireFreshReauth()
  @Throttle({ default: { limit: 3, ttl: 60 * 60 * 1000 } })
  @UseFilters(ExportRateLimitFilter)
  @ApiOperation({ summary: "Export my personal data as one JSON file (requires a fresh re-authentication)" })
  async exportAccount(@Request() req: any): Promise<StreamableFile> {
    const { stream, filename } = await this.exporter.open(req.user.userId);
    const userId: string = req.user.userId;
    return new StreamableFile(stream, { type: "application/json", disposition: `attachment; filename="${filename}"` })
      // A failure while streaming must never look like a complete file: drop the connection, answer nothing.
      .setErrorHandler((_err, res) => (res as unknown as { destroy(): void }).destroy())
      // Class name, user id and a fixed code only: the message and stack of a data error can carry row values.
      .setErrorLogger((err) =>
        LoggerService.logError("account_export_stream_failed", {
          error: new Error("account_export_stream_failed"),
          user: { id: userId },
          data: { errorClass: err?.constructor?.name ?? "unknown", code: "EXPORT_STREAM_FAILED" },
        }),
      );
  }
}
