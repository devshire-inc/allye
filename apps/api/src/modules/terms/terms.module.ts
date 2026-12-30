import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { TermsRepository } from "./infrastructure/terms.repository.js";
import { SystemTermsClock, TERMS_CLOCK } from "./terms-clock.js";
import { TermsController } from "./terms.controller.js";
import { TermsService } from "./terms.service.js";

@Module({
  imports: [DatabaseModule],
  controllers: [TermsController],
  providers: [TermsService, TermsRepository, { provide: TERMS_CLOCK, useClass: SystemTermsClock }],
  exports: [TermsService],
})
export class TermsModule {}
