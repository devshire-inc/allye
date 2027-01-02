import { Controller, Get, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ChallengeService } from './challenge.service.js';

@ApiTags('auth')
@Controller('auth/challenge')
export class ChallengeController {
  constructor(private readonly challenge: ChallengeService) {}

  @Get()
  @ApiOperation({ summary: 'The page of the human check whose token POST /auth/code needs; null where no check is needed' })
  @ApiResponse({ status: 200, description: '{ url } or null' })
  page(@Res() res: Response): void {
    // A returned null would be sent as an empty body
    res.json(this.challenge.page());
  }
}
