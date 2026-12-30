import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { QueryResultRow } from 'pg';
import { OAuthGrantRepository } from './infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from './infrastructure/oauth-transaction.service.js';
import { OAuthProviderService } from './oauth-provider.service.js';

export interface OAuthGrantInventoryItem {
  id: string;
  clientId: string;
  clientName: string;
  tenantId: string;
  tenantName: string;
  resource: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface OAuthGrantInventoryPage {
  items: OAuthGrantInventoryItem[];
  nextCursor: string | null;
}

interface TenantLabelRow extends QueryResultRow {
  id: string;
  name: string;
}

@Injectable()
export class OAuthGrantsService {
  constructor(
    private readonly grants: OAuthGrantRepository,
    private readonly tx: OAuthTransactionService,
    private readonly providerService: OAuthProviderService,
  ) {}

  async listOwned(
    userId: string,
    options: { tenantId?: string; cursor?: string; limit: number },
  ): Promise<OAuthGrantInventoryPage> {
    const page = await this.grants.listOwned(
      userId,
      options.tenantId,
      options.cursor,
      options.limit,
    );
    if (page.items.length === 0) {
      return { items: [], nextCursor: page.nextCursor };
    }
    const tenantIds = [...new Set(page.items.map((grant) => grant.tenantId))];
    const tenantNames = new Map<string, string>();
    if (tenantIds.length > 0) {
      const tenants = await this.tx.query<TenantLabelRow>(
        'SELECT id,name FROM tenants WHERE id=ANY($1::text[])',
        [tenantIds],
      );
      for (const tenant of tenants.rows) tenantNames.set(tenant.id, tenant.name);
    }

    const provider = await this.providerService.getProvider();
    const clientNames = new Map<string, string>();
    for (const clientId of new Set(page.items.map((grant) => grant.clientId))) {
      let client: Awaited<ReturnType<typeof provider.Client.find>>;
      try {
        client = await provider.Client.find(clientId);
      } catch {
        throw new ServiceUnavailableException('OAuth client metadata is unavailable');
      }
      const label = client?.metadata().client_name;
      clientNames.set(
        clientId,
        typeof label === 'string' && label.length > 0
          ? label.slice(0, 200)
          : clientId,
      );
    }

    return {
      items: page.items.map((grant) => ({
        id: grant.id,
        clientId: grant.clientId,
        clientName: clientNames.get(grant.clientId) ?? grant.clientId,
        tenantId: grant.tenantId,
        tenantName: tenantNames.get(grant.tenantId) ?? grant.tenantId,
        resource: grant.resource,
        scopes: [...grant.scopes],
        createdAt: grant.createdAt.toISOString(),
        expiresAt: grant.expiresAt.toISOString(),
        revokedAt: grant.revokedAt?.toISOString() ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }

  async revokeOwned(
    userId: string,
    grantId: string,
    correlationId: string,
  ): Promise<void> {
    await this.tx.run(async () => {
      const grant = await this.grants.find(grantId);
      if (!grant || grant.userId !== userId) {
        throw new NotFoundException('OAuth grant not found');
      }
      await this.grants.revoke(grant.id, {
        userId,
        correlationId,
        reason: 'user_request',
      });
    });
  }
}
