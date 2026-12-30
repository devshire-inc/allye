import {
  Controller,
  Get,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthGuard } from '../../access/permissions/guards/auth.guard.js';
import { SecureByTenantId } from '../../access/permissions/decorators/security.decorator.js';
import { MembersService } from './members.service.js';
import { MemberFilterDto } from './dto/member-filter.dto.js';

@ApiTags('members')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller('members')
export class MembersController {
  constructor(private readonly service: MembersService) {}

  @Get()
  @SecureByTenantId()
  @ApiOperation({ summary: 'List workspace members' })
  @ApiResponse({ status: 200, description: 'Members retrieved successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async list(@Request() req: any, @Query() filters: MemberFilterDto) {
    const tenantId = req.user.tenantId;
    const limit = Math.min(Math.max(parseInt(String(filters.limit ?? 50), 10) || 50, 1), 100);
    const offset = Math.max(parseInt(String(filters.offset ?? 0), 10) || 0, 0);

    const result = await this.service.list(tenantId, {
      query: filters.query,
      teamId: filters.teamId,
      limit,
      offset,
    });

    return {
      statusCode: 200,
      data: result.data,
      pagination: {
        total: result.total,
        limit,
        offset,
      },
    };
  }
}
