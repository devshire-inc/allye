import { Body, Controller, Get, HttpCode, HttpStatus, Post, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { NoPermissionRequired, RequireManage } from "../../access/permissions/decorators/permissions.decorator.js";
import { RequireSudo } from "../../access/permissions/decorators/sudo.decorator.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import type { ChangePreview } from "./billing-client.js";
import { BillingSessionGuard } from "./billing-session.guard.js";
import { BillingService, type BillingCaller, type BillingView } from "./billing.service.js";
import { ChangeDto, ChangePreviewDto, CheckoutDto } from "./dto/billing.dto.js";

interface BillingRequest {
  user: BillingCaller;
}

/** Billing of the organization of the session (ALY-380 D-42). Without billing on the server createBillingOffMiddleware answers 404 before. */
@ApiTags("billing")
@ApiBearerAuth()
@Controller("billing")
@UseGuards(AuthGuard, BillingSessionGuard, PermissionsGuard)
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get()
  @NoPermissionRequired("every active member may see why the organization is read-only; BillingService shows the subscription only to people who manage it")
  @ApiOperation({ summary: "Get the billing state of the organization" })
  read(@Request() { user }: BillingRequest): Promise<BillingView> {
    return this.billing.read(user);
  }

  @Post("checkout")
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Ask for the address of a payment page" })
  checkout(@Request() { user }: BillingRequest, @Body() dto: CheckoutDto): Promise<{ checkoutUrl: string }> {
    return this.billing.checkout(user, dto);
  }

  @Post("change/preview")
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "See what a change of seats or period costs; changes nothing" })
  preview(@Request() { user }: BillingRequest, @Body() dto: ChangePreviewDto): Promise<ChangePreview> {
    return this.billing.preview(user, dto);
  }

  @Post("change")
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.ORGANIZATION)
  @RequireSudo()
  @ApiOperation({ summary: "Change seats or period as the preview showed (requires a confirmation of the last 2 hours)" })
  change(@Request() { user }: BillingRequest, @Body() dto: ChangeDto): Promise<BillingView> {
    return this.billing.change(user, dto);
  }

  @Post("portal")
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.ORGANIZATION)
  @RequireSudo()
  @ApiOperation({ summary: "Ask for the address of the billing portal (requires a confirmation of the last 2 hours)" })
  portal(@Request() { user }: BillingRequest): Promise<{ url: string }> {
    return this.billing.portal(user);
  }

  @Post("free")
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Move an organization with one person and no running subscription to Free" })
  moveToFree(@Request() { user }: BillingRequest): Promise<BillingView> {
    return this.billing.moveToFree(user);
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Ask the billing service for the newest state" })
  refresh(@Request() { user }: BillingRequest): Promise<BillingView> {
    return this.billing.refresh(user);
  }
}
