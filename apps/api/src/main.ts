import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { env } from "./config/environments";
import { readDeploymentMode } from "./config/deployment.js";
import helmet from "helmet";
import cors from "cors";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { CorrelationMiddleware } from "./common/logging/correlation.middleware";
import { ResponseEnvelopeInterceptor } from "./common/http/response.interceptor";
import { GlobalExceptionsFilter } from "./common/http/exceptions.filter";
import { createValidationPipe } from "./common/http/api-error.js";
import { PrismaExceptionFilter } from "./common/http/prisma-exception.filter.js";
import { EncryptionService } from "./common/security/encryption.service.js";
import { OAuthProviderService } from "./modules/oauth/oauth-provider.service.js";
import { OAuthInteractionsService } from "./modules/oauth/oauth-interactions.service.js";
import { mountAuthorizeTokenLimits, mountDcrLimits } from "./modules/oauth/oauth-dcr-limits.middleware.js";
import { createCorsOptions } from "./config/cors.js";
import { applyRequestDefaults } from "./config/request-defaults.js";
import { BILLING_SETTINGS } from "./config/billing.js";
import { createBillingOffMiddleware } from "./modules/billing/billing-off.middleware.js";
import { applyIngestBodyLimit, applyJsonBodyLimit, applyStatementBodyLimit } from "./config/body-parser.js";
import { applyTrustProxy } from "./config/trust-proxy.js";
import { createEdgeProxyMiddleware, edgeProxyStartupWarning } from "./config/edge-proxy.js";
import { LoggerService } from "./common/logging/logger.service.js";
import { createClientIpMiddleware } from "./common/client-ip/client-ip.middleware.js";
import { createRequestStartedAtMiddleware } from "./common/http/request-started-at.js";

async function bootstrap() {
  const isProduction = process.env.NODE_ENV === 'production';
  // ALY-342 D-09: an unknown ALLYE_DEPLOYMENT stops here, before anything starts.
  const deployment = readDeploymentMode();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    logger: isProduction ? ['error', 'warn', 'log'] : ['error', 'warn', 'log', 'debug', 'verbose'],
  });
  LoggerService.logInfo("deployment_mode", { data: { mode: deployment } });
  LoggerService.logInfo("node_version", { data: { version: process.versions.node } });
  // ALY-192 D-11: req.ip is the address TRUST_PROXY_HOPS hops from the right of X-Forwarded-For.
  applyTrustProxy(app, env.TRUST_PROXY_HOPS);
  // ALY-200 D-12/BR-10: a request carrying a configured edge secret may override req.ip with CF-Connecting-IP;
  // the header is removed from every request. Registered before the client-IP store and the DCR mount.
  const edgeStartupWarning = edgeProxyStartupWarning(env.EDGE_PROXY_SECRET, env.TRUST_PROXY_HOPS);
  if (edgeStartupWarning) LoggerService.logWarn(edgeStartupWarning);
  app.use(createEdgeProxyMiddleware({ secrets: env.EDGE_PROXY_SECRET, warn: (event) => LoggerService.logWarn(event) }));
  // ALY-226 BR-03: the validated req.ip is readable anywhere in the request (Supabase sb-forwarded-for).
  app.use(createClientIpMiddleware());

  // ALY-37.7 (AC-14): the save deadline clock starts at request entry, before
  // any other middleware, parser or guard.
  app.use(createRequestStartedAtMiddleware());
  app.use(helmet());
  app.use(cors(createCorsOptions(env.CORS_ORIGIN)));
  app.use(new CorrelationMiddleware().use);
  // Mount Koa before Nest registers parsers and response envelopes.
  app.get(EncryptionService).onModuleInit();
  app.get(OAuthInteractionsService).mount(app.getHttpAdapter().getInstance());
  // ALY-98 D-04: per-source and body-size limits on POST /oauth/v2/register, ahead of the provider.
  mountDcrLimits(app.getHttpAdapter().getInstance(), {
    limits: { maxPerHourPerIp: env.OAUTH_DCR_MAX_PER_HOUR_PER_IP, maxBodyBytes: env.OAUTH_DCR_MAX_BODY_BYTES },
    isProduction,
    trustProxyHops: env.TRUST_PROXY_HOPS,
  });
  // Per-address limits on /oauth/v2/authorize and /oauth/v2/token, also ahead of the provider.
  mountAuthorizeTokenLimits(app.getHttpAdapter().getInstance());
  await app.get(OAuthProviderService).mount(app.getHttpAdapter().getInstance());
  applyRequestDefaults(app);
  // ALY-380 BR-09: without billing its routes answer 404 before anything reads the body or looks at the caller.
  app.use(createBillingOffMiddleware(app.get(BILLING_SETTINGS)));
  // Specs carry large markdown (API-F2-13): raise the JSON limit (OAuth above parses its own bodies).
  // ALY-201 BR-15: the ingest route keeps a 16 KB limit, answered before the global parser and every guard.
  applyIngestBodyLimit(app);
  applyStatementBodyLimit(app);
  applyJsonBodyLimit(app, env.JSON_BODY_LIMIT);
  // DTO validation errors answer 400 { code: "VALIDATION_FAILED", message, details.fields }.
  app.useGlobalPipes(createValidationPipe());
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new GlobalExceptionsFilter(), new PrismaExceptionFilter());

  // OAuth v2 is mounted separately and never passes through the /api router.
  app.setGlobalPrefix("api", {
    exclude: [
      "/health",
      "/docs",
    ],
  });

  if (process.env.ENABLE_SWAGGER === "true") {
    const swaggerConfig = new DocumentBuilder()
      .setTitle("Allye API")
      .setDescription(
        "Project management for people and coding agents: projects, epics, specs, tasks, knowledge base, todos, memories and skills",
      )
      .setVersion("0.1.0")
      .addBearerAuth()
      .addTag("auth", "Authentication and identity")
      .addTag("pat", "Personal Access Tokens management")
      .addTag("memories", "Memories CRUD & Search (semantic/keyword)")
      .addTag("projects", "Projects and project apps (Project → Epic → Spec → Task)")
      .addTag("epics", "Project epics (status calculated from specs)")
      .addTag("specs", "Project specs: versions, anchors, approvals, coverage and agent context")
      .addTag("tasks", "Spec tasks: transitions, dependencies, bulk creation and next ready task")
      .addTag("teams", "Team management and organization")
      .addTag("users", "User management and profiles")
      .addTag("access-groups", "Access groups and permissions management")
      .addTag("audit", "Audit logging and tracking")
      .addTag("health", "Health & diagnostics")
      .addTag("api-catalog", "API Catalog - OpenAPI specifications management")
      .addTag("todo-items", "Personal TODO items management")
      .addTag("embeddings", "Embeddings generation")
      .addTag("oauth", "OAuth 2.1 Authorization Server endpoints")
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup("docs", app, document, {
      customSiteTitle: "Allye API docs",
      explorer: true,
      swaggerOptions: {
        docExpansion: "none",
        tagsSorter: "alpha",
        operationsSorter: "method",
        persistAuthorization: true,
      },
    });
  }

  await app.listen(env.PORT, env.HOST);
  console.log(
    `Allye API running on ${env.HOST}:${env.PORT}`,
  );
  if (process.env.ENABLE_SWAGGER === "true") console.log(`API docs at http://${env.HOST}:${env.PORT}/docs`);
  console.log(
    `Health check available at http://${env.HOST}:${env.PORT}/health`,
  );
}

bootstrap();
