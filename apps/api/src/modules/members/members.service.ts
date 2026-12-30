import { Injectable } from '@nestjs/common';
import { MembersRepository, MemberListFilters } from './infrastructure/members.repository.js';

@Injectable()
export class MembersService {
  constructor(private readonly repo: MembersRepository) {}

  list(tenantId: string, filters?: MemberListFilters) {
    return this.repo.list(tenantId, filters);
  }
}
