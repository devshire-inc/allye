import { SetMetadata } from '@nestjs/common';
import { ClientModule } from '@prisma/client';

export const TEAM_SCOPE_KEY = 'team-scoped-module';
export const TeamScoped = (module: ClientModule) => SetMetadata(TEAM_SCOPE_KEY, module);
