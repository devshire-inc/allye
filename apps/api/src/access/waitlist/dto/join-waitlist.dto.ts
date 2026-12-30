import { ApiProperty } from "@nestjs/swagger";

/**
 * Documentation shape of POST /api/waitlist (ALY-237 D-40). Deliberately without class-validator decorators and not
 * used as the handler's parameter type: the global ValidationPipe would answer 400 before the service's 422
 * EMAIL_INVALID, and `forbidNonWhitelisted` would let extra fields change the answer.
 */
export class JoinWaitlistDto {
  @ApiProperty({ example: "jane@example.com", description: "Email address to put on the waitlist." })
  email!: string;
}
