import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { CreateTenantUserDto } from '../dto/create-tenant-user.dto.js';

@Injectable()
export class TenantUsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(tenantId: string, dto: CreateTenantUserDto) {
    return this.prisma.tenantUser.create({
      data: {
        tenant_id: tenantId,
        user_id: dto.userId,
        email: dto.email,
        name: dto.name,
        status: dto.status || 'active',
      },
    });
  }

  async findByEmail(tenantId: string, email: string) {
    return this.prisma.tenantUser.findFirst({
      where: {
        tenant_id: tenantId,
        email,
      },
    });
  }

  async findById(tenantId: string, id: string) {
    return this.prisma.tenantUser.findFirst({
      where: {
        id,
        tenant_id: tenantId,
      },
    });
  }

  async list(tenantId: string) {
    return this.prisma.tenantUser.findMany({
      where: {
        tenant_id: tenantId,
      },
      include: {
        user: true,
        access_groups: {
          include: {
            group: {
              include: {
                group_permissions: true,
              },
            },
          },
        },
      },
    });
  }
}
