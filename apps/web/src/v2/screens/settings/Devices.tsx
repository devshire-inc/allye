import { useState } from "react";

import { format } from "date-fns";

import { PixelIcon } from "@v2/assets";
import { Button, Card, EmptyState, ErrorState, toast, toUserError, useConfirm, type UserError } from "@v2/ui";

import { agentKindName } from "@/lib/agent-kinds";
import type { HookDevice } from "@/services/hook-credentials.service";

import { DetailedLiveSwitch } from "./DetailedLiveSwitch";
import { InstallSection } from "./InstallSection";
import { useDevices } from "./hooks/use-devices";
import { ICON_EMPTY, ICON_INLINE } from "./icon-sizes";
import { InfoRow, PanelLabel, SectionHeader, SectionSkeleton } from "./settings-ui";

const formatDate = (value: string) => format(new Date(value), "MMM d, yyyy, h:mm a");

/** Paired devices (hook credentials, ALY-196): list across organizations and revoke, then the Detailed Live switch (ALY-259 D-48). Ungated like the rest of Settings. */
export function DevicesSection({ mobile }: { mobile: boolean }) {
  const { devices, isLoading, error, refetch, revoke } = useDevices();
  const confirm = useConfirm();
  const [revokingIds, setRevokingIds] = useState<ReadonlySet<string>>(new Set());
  const [revokeErrors, setRevokeErrors] = useState<Readonly<Record<string, UserError>>>({});

  const onRevoke = async (device: HookDevice) => {
    const ok = await confirm({
      title: "Revoke device?",
      description: `Revoke ${device.deviceName} in ${device.tenantName}? It will stop receiving your Allye preferences until you pair it again.`,
      confirmLabel: "Revoke device",
      tone: "danger",
    });
    if (!ok) return;
    setRevokingIds((current) => new Set(current).add(device.id));
    setRevokeErrors(({ [device.id]: _cleared, ...rest }) => rest);
    try {
      await revoke(device.id);
      toast.success("Device revoked");
    } catch (cause) {
      const error = toUserError(cause, { operation: "settings.devices.revoke" });
      setRevokeErrors((current) => ({ ...current, [device.id]: error }));
    } finally {
      setRevokingIds((current) => {
        const next = new Set(current);
        next.delete(device.id);
        return next;
      });
    }
  };

  let body;
  if (isLoading) {
    body = <SectionSkeleton />;
  } else if (error) {
    body = (
      <div className="flex flex-col gap-ay-8">
        <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Devices could not be loaded</p>
        <ErrorState variant="inline" error={toUserError(error, { operation: "settings.devices.list" })} onRetry={refetch} />
      </div>
    );
  } else if (devices.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name="plug" size={ICON_EMPTY} />}
        title="No paired devices"
        description="Run /allye:hooks pair in Claude Code to start every session with your Allye preferences. For other tools, the guided setup offers pairing where the tool supports it."
      />
    );
  } else {
    body = (
      <div className="flex flex-col gap-ay-12">
        {devices.map((device) => (
          <Card key={device.id} padding="24" gap="12" data-testid={`device-${device.id}`}>
            <div className="flex min-w-0 flex-col gap-ay-4">
              <span className="break-words text-ay-lg font-semibold text-ay-t">{device.deviceName}</span>
              <span className="break-words text-ay-sm text-ay-m">{device.tenantName}</span>
            </div>
            <InfoRow label="Paired through">
              <span className="break-words">{device.clientName}</span>
            </InfoRow>
            <InfoRow label="Client">
              <span className="break-words">{agentKindName(device.clientKind)}</span>
            </InfoRow>
            <InfoRow label="Paired">
              <time dateTime={device.createdAt}>{formatDate(device.createdAt)}</time>
            </InfoRow>
            <InfoRow label="Last used">
              {device.lastUsedAt ? <time dateTime={device.lastUsedAt}>{formatDate(device.lastUsedAt)}</time> : "Never"}
            </InfoRow>
            <InfoRow label="Expires">
              <time dateTime={device.expiresAt}>{formatDate(device.expiresAt)}</time>
            </InfoRow>
            {revokeErrors[device.id] ? (
              <div className="flex flex-col gap-ay-6">
                <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Device could not be revoked</p>
                <ErrorState variant="inline" error={revokeErrors[device.id]} />
              </div>
            ) : null}
            <div className={mobile ? "flex" : "flex justify-end"}>
              <Button
                variant="secondary"
                className={mobile ? "w-full" : undefined}
                loading={revokingIds.has(device.id)}
                aria-label={`Revoke ${device.deviceName}`}
                leadingIcon={<PixelIcon name="ban" size={ICON_INLINE} />}
                onClick={() => void onRevoke(device)}
              >
                Revoke device
              </Button>
            </div>
          </Card>
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-ay-24">
      <section aria-label="Paired devices" className="flex flex-col gap-ay-14">
        <PanelLabel>PAIRED DEVICES</PanelLabel>
        <SectionHeader
          title="Paired devices"
          subtitle="Review and revoke the devices paired to your Allye account."
        />
        {body}
      </section>
      <DetailedLiveSwitch mobile={mobile} />
      <InstallSection mobile={mobile} />
    </div>
  );
}
