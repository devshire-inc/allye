import { Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { isCertificateCheckOn, pgConnection } from '../../../database/database-tls.js';
import type { GrantActor } from '../oauth-contracts.js';

interface TransactionContext {
  connection?: Promise<PoolClient>;
  client?: PoolClient;
  operationalFailure: boolean;
  grantRevocation: boolean;
  actor: GrantActor;
}

@Injectable()
export class OAuthTransactionService implements OnModuleDestroy {
  private pool?: Pool;
  private readonly storage = new AsyncLocalStorage<TransactionContext>();

  constructor(private readonly config: ConfigService) {}

  private getPool(): Pool {
    if (!this.pool) {
      const checkCertificate = isCertificateCheckOn(this.config.get<string>('OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED'));
      this.pool = new Pool({
        ...pgConnection(this.config.getOrThrow<string>('OAUTH_DATABASE_URL'), checkCertificate),
        connectionTimeoutMillis: 5000,
        statement_timeout: 10000,
        options: '-c timezone=UTC',
      });
      // Idle connection failures cannot crash the process or disclose connection details.
      this.pool.on('error', () => { this.markOperationalFailure(); });
    }
    return this.pool;
  }

  async run<T>(operation: () => Promise<T>, shouldCommit?: (result: T) => boolean): Promise<T> {
    if (this.storage.getStore()) return operation();
    const context: TransactionContext = { operationalFailure: false, grantRevocation: false, actor: { userId: null, correlationId: '', reason: 'security' } };
    return this.storage.run(context, async () => {
      let discard = false;
      try {
        const result = await operation();
        if (context.operationalFailure) throw new ServiceUnavailableException('OAuth storage unavailable');
        if (context.connection) {
          const client = await context.connection;
          const command = shouldCommit && !shouldCommit(result) ? 'ROLLBACK' : 'COMMIT';
          try { await client.query(command); }
          catch {
            context.operationalFailure = true;
            discard = true;
            throw new ServiceUnavailableException('OAuth storage unavailable');
          }
        }
        return result;
      } catch (error) {
        if (context.client) {
          try { await context.client.query('ROLLBACK'); }
          catch { discard = true; }
        }
        if (context.operationalFailure) throw new ServiceUnavailableException('OAuth storage unavailable');
        throw error;
      } finally {
        context.client?.release(discard);
      }
    });
  }

  private async connect(context: TransactionContext): Promise<PoolClient> {
    const client = await this.getPool().connect();
    context.client = client;
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '10s'");
    await client.query('SELECT pg_advisory_xact_lock(2292, 1)');
    return client;
  }

  async query<T extends QueryResultRow>(text: string, values?: readonly unknown[]): Promise<QueryResult<T>> {
    const context = this.storage.getStore();
    if (!context && !/^\s*(?:SELECT|SHOW)\b/i.test(text)) return this.run(() => this.query<T>(text, values));
    try {
      const client = context ? await (context.connection ??= this.connect(context)) : this.getPool();
      // The columns are `timestamp` in UTC; pg would write a Date in the time zone of the process.
      return await client.query<T>(text, values?.map((value) => (value instanceof Date ? value.toISOString() : value)));
    } catch {
      if (context) context.operationalFailure = true;
      throw new ServiceUnavailableException('OAuth storage unavailable');
    }
  }

  markGrantRevocation(): void {
    const context = this.storage.getStore();
    if (!context) throw new Error('Grant revocation requires an OAuth transaction');
    context.grantRevocation = true;
  }

  hasGrantRevocation(): boolean { return this.storage.getStore()?.grantRevocation ?? false; }

  markOperationalFailure(): void {
    const context = this.storage.getStore();
    if (context) context.operationalFailure = true;
  }

  setActor(actor: GrantActor): void {
    const context = this.storage.getStore();
    if (!context) throw new Error('Grant actor requires an OAuth transaction');
    context.actor = actor;
  }

  getActor(): GrantActor {
    return this.storage.getStore()?.actor ?? { userId: null, correlationId: '', reason: 'security' };
  }

  async onModuleDestroy(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    await pool?.end();
  }
}
