import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { CreateTenantDto } from "../dto/create-tenant.dto.js";

@Injectable()
export class TenantsRepository {
  constructor(private readonly prisma: PrismaService) {}

  list(ownerId: string, returnDescription: boolean = false) {
    const select = returnDescription
      ? {
          id: true,
          user_id: true,
          name: true,
          description: true,
          type: true,
          status: true,
          created_at: true,
          updated_at: true,
        }
      : {
          id: true,
          user_id: true,
          name: true,
          description: true,
          type: true,
          status: true,
          created_at: true,
          // description: false - NÃO retorna por padrão para economia de tokens
        };

    return this.prisma.tenant.findMany({
      where: { user_id: ownerId },
      orderBy: { created_at: "desc" },
      select,
    });
  }

  async get(ownerId: string, id: string, returnDescription: boolean = false) {
    const select = returnDescription
      ? {
          id: true,
          user_id: true,
          name: true,
          description: true,
          type: true,
          status: true,
          created_at: true,
          updated_at: true,
        }
      : {
          id: true,
          user_id: true,
          name: true,
          description: true,
          type: true,
          status: true,
          created_at: true,
          // description: false - NÃO retorna por padrão para economia de tokens
        };

    return this.prisma.tenant.findFirst({
      where: {
        id,
        user_id: ownerId,
      },
      select,
    });
  }

  // Used by the sign-up only
  create(ownerId: string, dto: CreateTenantDto) {
    return this.prisma.tenant.create({
      data: {
        user_id: ownerId,
        name: dto.name,
        description: dto.description || "",
        type: dto.type,
        status: dto.status || "active",
        plan_id: dto.planId,
      },
    });
  }

  // There is no update or delete here on purpose
}
