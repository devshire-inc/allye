import { Injectable, NotFoundException } from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { TenantsRepository } from "./infrastructure/tenants.repository.js";
import { CreateTenantDto } from "./dto/create-tenant.dto.js";

@Injectable()
export class TenantsService {
  constructor(
    private readonly repo: TenantsRepository,
    private readonly i18n: I18nService,
  ) {}

  list(ownerId: string, returnDescription: boolean = false) {
    return this.repo.list(ownerId, returnDescription);
  }

  async get(ownerId: string, id: string, returnDescription: boolean = false) {
    const tenant = await this.repo.get(ownerId, id, returnDescription);
    if (!tenant) {
      throw new NotFoundException("tenants.not_found");
    }
    return tenant;
  }

  // Used by the sign-up only
  create(ownerId: string, dto: CreateTenantDto) {
    return this.repo.create(ownerId, dto);
  }

  // There is no update or delete here on purpose
}
