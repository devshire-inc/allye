import { Module } from "@nestjs/common";
import { MailModule } from "../../common/mail/mail.module.js";
import { AuthBridgeModule } from "../auth-bridge/auth-bridge.module.js";
import { GateModule } from "../gate/gate.module.js";
import { SupabaseModule } from "../supabase/supabase.module.js";
import { WaitlistPostResponseProcessor } from "./waitlist-post-response.processor.js";
import { WaitlistRepository } from "./waitlist.repository.js";
import { WAITLIST_SCHEDULER, WaitlistService, deferToNextTurn } from "./waitlist.service.js";

/** Waitlist (ALY-237), switched off (ALY-377 BR-08): it has no route any more; the code stays until the cleanup. PrismaService is global. */
@Module({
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
