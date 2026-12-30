import { forwardRef, Module } from "@nestjs/common";
import { AuditService } from "./audit.service.js";
import { AuditController } from "./audit.controller.js";
import { AuditLogsRepository } from "./infrastructure/audit-logs.repository.js";
import { AuditConfigRepository } from "./infrastructure/audit-config.repository.js";
import { AuditCleanupService } from "./services/audit-cleanup.service.js";
import { DatabaseModule } from "../../database/database.module.js";
import { SkillsModule } from "../skills/skills.module.js";

@Module({
  imports: [DatabaseModule, forwardRef(() => SkillsModule)],
  controllers: [AuditController],
  providers: [
    AuditService,
    AuditLogsRepository,
    AuditConfigRepository,
    AuditCleanupService,
  ],
  exports: [
    AuditService, // Exportar para usar em outros módulos
  ],
})
export class AuditModule {}
