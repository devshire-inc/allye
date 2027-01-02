import { Module, Global } from "@nestjs/common";
import { LoggerModule as PinoLoggerModule } from "nestjs-pino";
import { LoggerService } from "./logger.service.js";
import { safeRequestPath } from "./redact-sensitive.js";

export const loggerConfig = {
  forRoutes: ["{*splat}"],
  pinoHttp: {
    // Desabilitar auto-log de requests HTTP (usamos nosso LoggingInterceptor)
    autoLogging: false,

    transport:
      process.env.NODE_ENV !== "production"
        ? {
            target: "pino-pretty",
            options: {
              colorize: true,
              singleLine: true,
              translateTime: "SYS:standard",
            },
          }
        : undefined,
    base: {
      service: process.env.SERVICE_NAME || "allye-backend",
    },
    customProps: (req: any) => ({
      correlationId: req.correlationId,
      requestId: req.requestId,
    }),
    serializers: {
      req(req: any) {
        return {
          method: req.method,
          url: safeRequestPath(req),
          correlationId: req.correlationId,
          requestId: req.requestId,
        };
      },
    },
    level: process.env.LOG_LEVEL || "info",
  },
};

@Global()
@Module({
  imports: [PinoLoggerModule.forRoot(loggerConfig)],
  providers: [LoggerService],
  exports: [LoggerService],
})
export class LoggerModule {}
