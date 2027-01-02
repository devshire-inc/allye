import { Module } from '@nestjs/common';
import { ChallengeController } from './challenge.controller.js';
import { CHALLENGE_SETTINGS, ChallengeService, readChallengeSettings } from './challenge.service.js';

@Module({
  controllers: [ChallengeController],
  providers: [ChallengeService, { provide: CHALLENGE_SETTINGS, useFactory: () => readChallengeSettings() }],
  exports: [ChallengeService],
})
export class ChallengeModule {}
