import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '../../access/jwt/jwt.service.js';
import type { ConsentIdentity } from '../../access/jwt/jwt.service.js';
import { OAuthTransactionService } from './infrastructure/oauth-transaction.service.js';

@Injectable()
export class IdentityForConsentService {
  constructor(private readonly jwt: JwtService, private readonly tx: OAuthTransactionService) {}

  async authenticate(authorization: string): Promise<ConsentIdentity> {
    const identity = await this.jwt.verifyConsentBearer(authorization);
    // Also refuses an ended sign-in, by the rule of identity-context.ts. The column holds UTC.
    const user = await this.tx.query(`SELECT u.id FROM users u WHERE u.id=$1 AND u.status='active'
      AND (u.sessions_valid_from IS NULL OR $2::bigint >= floor(extract(epoch FROM u.sessions_valid_from)))
      AND NOT EXISTS (SELECT 1 FROM ended_sessions e WHERE e.user_id=u.id AND e.auth_time=$2::bigint)`,
      [identity.userId, Math.floor(identity.sessionStart)]);
    if (user.rowCount !== 1) throw new UnauthorizedException('invalid_identity');
    return identity;
  }
}
