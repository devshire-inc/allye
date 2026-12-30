export interface TenantSettings {
  id: string;
  tenantId: string;
  cascadeStatusMove: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TenantInfo {
  id: string;
  name: string;
  description?: string;
  type: string;
  status: string;
  mfaRequired: boolean;
  createdAt: string;
  updatedAt: string;
}

/** One limit of `GET /api/organization/usage` (ALY-343, D-02). `limit: null` is unlimited; 0 is a real limit. */
export interface PlanUsageLimit {
  /** Open set: the server may send a feature this app does not know. */
  feature: string;
  scope: "organization" | "user";
  unit: "count" | "mb";
  used: number;
  limit: number | null;
}

export interface PlanUsage {
  plan: { name: string; type: string };
  limits: PlanUsageLimit[];
}
