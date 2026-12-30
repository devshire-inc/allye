import { useCallback, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { notifyError, runWithSudoRetry, toast } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useOrganizationTenant } from "@/hooks/use-organization";
import { queryKeys } from "@/lib/query-keys";
import { organizationService } from "@/services/organization.service";
import type { TenantInfo } from "@/types/organization.types";

export type OrganizationField = "name" | "description";

const OPERATION = "organization.update";

/**
 * Organization screen state (ALY-76.3, v1 `pages/Organization.tsx`): the shared tenant query plus v2-owned
 * mutations. The shared mutation hooks toast on their own (v1 `sonner`), which would double the v2 message,
 * so the writes go straight to `organizationService`, each through `runWithSudoRetry` (OE6) and a single
 * `notifyError` (OE2/OE3). Field edits apply optimistically and roll back on failure (O6).
 */
export function useOrganizationSettings() {
  const queryClient = useQueryClient();
  const { requestSudo } = useSudo();
  const query = useOrganizationTenant();
  const [override, setOverride] = useState<Partial<Record<OrganizationField, string>>>({});
  const [saving, setSaving] = useState<OrganizationField | null>(null);
  const [mfaTarget, setMfaTarget] = useState<boolean | null>(null);

  const store = useCallback(
    (updated: TenantInfo) => queryClient.setQueryData(queryKeys.organization.tenant(), updated),
    [queryClient],
  );

  const tenantMutation = useMutation({
    mutationFn: (data: { name?: string; description?: string }) =>
      runWithSudoRetry(() => organizationService.updateTenant(data), requestSudo),
    onSuccess: store,
  });
  const mfaMutation = useMutation({
    mutationFn: (data: { mfa_required: boolean }) =>
      runWithSudoRetry(() => organizationService.updateMfa(data), requestSudo),
    onSuccess: store,
  });

  const tenant = query.data ? { ...query.data, ...override } : undefined;

  const saveField = useCallback(
    async (field: OrganizationField, value: string): Promise<boolean> => {
      setOverride((prev) => ({ ...prev, [field]: value }));
      setSaving(field);
      try {
        await tenantMutation.mutateAsync({ [field]: value });
        toast.success("Organization info updated");
        return true;
      } catch (error) {
        notifyError(error, { operation: OPERATION });
        return false;
      } finally {
        // Success: the cache already holds the server value. Failure: roll back to the stored value.
        setOverride((prev) => {
          const next = { ...prev };
          delete next[field];
          return next;
        });
        setSaving(null);
      }
    },
    [tenantMutation],
  );

  const setMfaRequired = useCallback(
    async (required: boolean): Promise<boolean> => {
      setMfaTarget(required);
      try {
        await mfaMutation.mutateAsync({ mfa_required: required });
        toast.success("MFA settings updated");
        return true;
      } catch (error) {
        notifyError(error, { operation: OPERATION });
        return false;
      } finally {
        setMfaTarget(null);
      }
    },
    [mfaMutation],
  );

  return {
    tenant,
    isLoading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
    saving,
    saveField,
    mfaRequired: mfaTarget ?? tenant?.mfaRequired ?? false,
    mfaPending: mfaTarget !== null,
    setMfaRequired,
  };
}
