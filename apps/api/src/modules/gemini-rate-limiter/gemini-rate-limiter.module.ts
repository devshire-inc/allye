import { Global, Module } from "@nestjs/common";
import { GeminiRateLimiterService } from "./gemini-rate-limiter.service.js";

@Global()
@Module({
  providers: [GeminiRateLimiterService],
  exports: [GeminiRateLimiterService],
})
export class GeminiRateLimiterModule {}
