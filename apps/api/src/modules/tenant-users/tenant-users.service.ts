import { Injectable, ConflictException } from '@nestjs/common';
import { TenantUsersRepository } from './infrastructure/tenant-users.repository.js';
import { CreateTenantUserDto } from './dto/create-tenant-user.dto.js';

@Injectable()
export class TenantUsersService {
  constructor(private readonly repository: TenantUsersRepository) {}

  async create(tenantId: string, dto: CreateTenantUserDto) {
    // Verificar se já existe um usuário com este email no tenant
    const existingUser = await this.repository.findByEmail(tenantId, dto.email);
    if (existingUser) {
      throw new ConflictException(`User with email ${dto.email} already exists in this tenant`);
    }

    return this.repository.create(tenantId, dto);
  }

  async findByEmail(tenantId: string, email: string) {
    return this.repository.findByEmail(tenantId, email);
  }

  async findById(tenantId: string, id: string) {
    return this.repository.findById(tenantId, id);
  }

  async list(tenantId: string) {
    return this.repository.list(tenantId);
  }
}
