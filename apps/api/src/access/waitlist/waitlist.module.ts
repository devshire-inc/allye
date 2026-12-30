import { Module } from "@nestjs/common";
import { MailModule } from "../../common/mail/mail.module.js";
import { AuthBridgeModule } from "../auth-bridge/auth-bridge.module.js";
import { GateModule } from "../gate/gate.module.js";
import { SupabaseModule } from "../supabase/supabase.module.js";
import { WaitlistController } from "./waitlist.controller.js";
import { WaitlistPostResponseProcessor } from "./waitlist-post-response.processor.js";
import { WaitlistRepository } from "./waitlist.repository.js";
import { WAITLIST_SCHEDULER, WaitlistService, deferToNextTurn } from "./waitlist.service.js";

/** Public waitlist (ALY-237). PrismaService is global. */
@Module({
  controllers: [WaitlistController],
  imports: [AuthBridgeModule, GateModule, MailModule, SupabaseModule],
  providers: [
    WaitlistRepository,
    WaitlistPostResponseProcessor,
    WaitlistService,
    { provide: WAITLIST_SCHEDULER, useValue: deferToNextTurn },
  ],
  exports: [WaitlistService],
})
export class WaitlistModule {}
