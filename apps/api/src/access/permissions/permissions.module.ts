import { Module, Global } from "@nestjs/common";
import { PermissionsService } from "./permissions.service.js";

/**
 * 🔐 PERMISSIONS MODULE
 * Global module that provides the PermissionsService for checking user permissions.
 * This module is global so it can be used across the application without importing.
 */
@Global()
@Module({
  providers: [PermissionsService],
  exports: [PermissionsService],
})
export class PermissionsModule {}
