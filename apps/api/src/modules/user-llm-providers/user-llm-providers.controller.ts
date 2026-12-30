import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Request,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { AuthGuard } from '../../access/permissions/guards/auth.guard.js';
import { UserLlmProvidersService } from './user-llm-providers.service.js';
import {
  CreateUserLlmProviderDto,
  UpdateUserLlmProviderDto,
  UserLlmProviderResponseDto,
} from './dto/index.js';

@ApiTags('user-llm-providers')
@Controller('user-llm-providers')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class UserLlmProvidersController {
  constructor(private readonly service: UserLlmProvidersService) {}

  @Post()
  @ApiOperation({ summary: 'Add a new LLM provider API key' })
  @ApiResponse({
    status: 201,
    description: 'Provider configured successfully',
    type: UserLlmProviderResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'Provider already configured for this user',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  create(
    @Request() req: any,
    @Body() dto: CreateUserLlmProviderDto,
  ): Promise<UserLlmProviderResponseDto> {
    return this.service.create(req.user.userId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get all configured LLM providers' })
  @ApiResponse({
    status: 200,
    description: 'Providers retrieved successfully',
    type: [UserLlmProviderResponseDto],
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  findAll(@Request() req: any): Promise<UserLlmProviderResponseDto[]> {
    return this.service.findAll(req.user.userId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a specific LLM provider configuration' })
  @ApiResponse({
    status: 200,
    description: 'Provider retrieved successfully',
    type: UserLlmProviderResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Provider not found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  findOne(
    @Request() req: any,
    @Param('id') id: string,
  ): Promise<UserLlmProviderResponseDto> {
    return this.service.findOne(req.user.userId, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a LLM provider configuration' })
  @ApiResponse({
    status: 200,
    description: 'Provider updated successfully',
    type: UserLlmProviderResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Provider not found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  update(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateUserLlmProviderDto,
  ): Promise<UserLlmProviderResponseDto> {
    return this.service.update(req.user.userId, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a LLM provider configuration' })
  @ApiResponse({ status: 204, description: 'Provider removed successfully' })
  @ApiResponse({ status: 404, description: 'Provider not found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  remove(@Request() req: any, @Param('id') id: string): Promise<void> {
    return this.service.delete(req.user.userId, id);
  }
}
