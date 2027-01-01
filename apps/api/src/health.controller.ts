import { Controller, Get } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { SkipThrottle } from "@nestjs/throttler";

@ApiTags("health")
@Controller("health")
@SkipThrottle() // Health check não deve ter rate limit
export class HealthController {
  @Get()
  @ApiOperation({ summary: "Healthcheck" })
  @ApiOkResponse({
    description: "Service status",
    schema: { example: { status: "ok", release: "3f2c1e0", node: "26" } },
  })
  getHealth() {
    // APP_RELEASE_SHA is stamped by the deploy workflow so it can tell when the new
    // build is live before running post-deploy database migrations.
    // Only the major version of Node is public; the start log has the exact one.
    return { status: "ok", release: process.env.APP_RELEASE_SHA ?? null, node: process.version.slice(1).split(".")[0] };
  }
}
