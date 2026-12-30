// Main exports
export { LoggerModule } from "./logger.module.js";
export { LoggerService } from "./logger.service.js";
export { CorrelationMiddleware } from "./correlation.middleware.js";
export { LoggingInterceptor } from "./logging.interceptor.js";
export { ErrorLoggingFilter } from "./error-logging.filter.js";

// Config
export { loggingConfig } from "./logging.config.js";

// Types
export * from "./types/log-event.interface.js";

// Constants
export {
  CORRELATION_ID_HEADER,
  REQUEST_ID_HEADER,
} from "./correlation.middleware.js";
