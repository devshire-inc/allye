import { INestApplication, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { isCertificateCheckOn, prismaDatabaseUrl } from './database-tls.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    const logQueries = process.env.PRISMA_LOG_QUERIES === 'true';
    const databaseUrl = process.env.DATABASE_URL;
    // Without it Prisma would look for an address in a .env file on its own, and use it unchecked.
    if (!databaseUrl) throw new Error('DATABASE_URL is required');
    super({
      datasources: {
        db: { url: prismaDatabaseUrl(databaseUrl, isCertificateCheckOn(process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED)) },
      },
      // Internal to the session check: never part of a returned user row; a query that needs it selects it.
      omit: { user: { sessions_valid_from: true } },
      log: logQueries
        ? [
            { emit: 'event', level: 'query' },
            { emit: 'stdout', level: 'warn' },
            { emit: 'stdout', level: 'error' },
          ]
        : [
            { emit: 'stdout', level: 'warn' },
            { emit: 'stdout', level: 'error' },
          ],
    });

    if (logQueries) {
      // e.query is the SQL with placeholders; e.params (the values) is never logged.
      (this as any).$on('query', (e: any) => {
        if (e.duration > 100) {
          this.logger.warn(
            `SLOW QUERY (${e.duration}ms): ${e.query.substring(0, 200)}`,
          );
        }
      });
    }
  }

  async onModuleInit() {
    await this.$connect();
  }

  /** Releases the pool when the Nest context closes, so a closed test module does not keep its connections. */
  async onModuleDestroy() {
    await this.$disconnect();
  }

  async enableShutdownHooks(app: INestApplication) {
    // New Prisma versions may not expose typed event names here; use process hooks instead
    process.on('beforeExit', async () => {
      await app.close();
    });
  }
}


