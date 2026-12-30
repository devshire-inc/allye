export type OAuthGrantRecord = {
  id: string;
  userId: string;
  tenantId: string;
  clientId: string;
  resource: string;
  scopes: readonly string[];
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeReason: string | null;
};

export type GrantActor = {
  userId: string | null;
  correlationId: string;
  reason: 'user_request' | 'client_request' | 'refresh_replay' | 'security';
};

export type ServicePrincipal = {
  clientId: string;
  resource: string;
  scopes: readonly ['mcp:delegate'];
  expiresAt: number;
};
