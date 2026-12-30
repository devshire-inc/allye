import { Module } from "@nestjs/common";
import { UserSettingsController } from "./user-settings.controller.js";
import { UserSettingsService } from "./user-settings.service.js";
import { UserSettingsRepository } from "./infrastructure/user-settings.repository.js";

@Module({
  controllers: [UserSettingsController],
  providers: [UserSettingsService, UserSettingsRepository],
  exports: [UserSettingsService],
})
export class UserSettingsModule {}
