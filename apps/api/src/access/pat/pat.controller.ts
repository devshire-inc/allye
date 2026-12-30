import { Body, Controller, Delete, Get, NotFoundException, Param, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../permissions/guards/auth.guard.js';
import { PatService } from './pat.service.js';
import { CreatePatDto } from './dto/create-pat.dto.js';
import { RequireSudo } from '../permissions/decorators/sudo.decorator.js';
import { AuditAction, AuditEntity } from '../../modules/audit/types/audit.types.js';

@ApiTags('pat')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller('auth/pat')
export class PatController {
  constructor(private readonly pat: PatService) {}

  @Post()
  @RequireSudo()
  @ApiOperation({ summary: 'Create a Personal Access Token (shown once)' })
  @ApiBody({ type: CreatePatDto })
  @ApiOkResponse({ description: 'PAT string', schema: { example: { token: 'pat_ab12cd.ef34...5678' } } })
  async create(@Body() dto: CreatePatDto, @Request() req: any) {
    const ownerId = req.user.userId as string;
    return this.pat.create(ownerId, req.user.tenantId as string, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List my PATs of the current organization (no secrets)' })
  async list(@Request() req: any) {
    const ownerId = req.user.userId as string;
    return this.pat.list(ownerId, req.user.tenantId as string);
  }

  @Delete(':id')
  @RequireSudo()
  @ApiOperation({ summary: 'Revoke my PAT of the current organization by id' })
  @ApiNotFoundResponse({ description: 'No such token of mine in the current organization; nothing was revoked' })
  async revoke(@Param('id') id: string, @Request() req: any) {
    const ownerId = req.user.userId as string;
    const { count } = await this.pat.revoke(ownerId, req.user.tenantId as string, id);
    // The same answer for an unknown id and a token of another organization, which stays valid (ALY-331 AC-03).
    if (count === 0) throw new NotFoundException('This token was not found in the current organization. Nothing was revoked.');
    return { ok: true };
  }
}
