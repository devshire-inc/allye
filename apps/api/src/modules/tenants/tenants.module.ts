import { Module } from "@nestjs/common";
import { TenantsService } from "./tenants.service.js";
import { TenantsRepository } from "./infrastructure/tenants.repository.js";

@Module({
  imports: [],
  controllers: [],
  providers: [TenantsService, TenantsRepository],
  exports: [TenantsService],
})
export class TenantsModule {}
