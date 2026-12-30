import { Controller, Get } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { JwtService } from "../../access/jwt/jwt.service.js";

/** Public key discovery only; no authenticated skill data is exposed. */
@ApiTags("skills")
@Controller("skills/distribution-execution")
export class DistributionExecutionController {
  constructor(private readonly jwt: JwtService) {}

  @Get("jwks")
  @ApiOperation({ summary: "Public JWKS for skill distribution execution JWS verification" })
  jwks() {
    return this.jwt.getSkillDistributionExecutionJwks();
  }
}
