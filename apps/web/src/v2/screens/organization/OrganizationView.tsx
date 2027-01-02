import type { ReactNode } from "react";

import { Card, DotGrid, ErrorState, MonoTitle, Skeleton, Switch, useConfirm } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import { usePasskeysEnabled } from "@/hooks/use-passkey-support";

import { EditableRow } from "./EditableRow";
import { useOrganizationSettings } from "./hooks/use-organization-settings";

function initials(name: string | undefined): string {
  const words = (name ?? "").split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words.slice(0, 2).map((w) => w[0]) : [...(words[0] ?? "")].slice(0, 2);
  return letters.join("").toUpperCase() || "—";
}

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <Card aria-label={title} role="region" className="max-w-ay-doc animate-ay-rise motion-reduce:animate-none">
      <div className="flex flex-col gap-ay-4">
        <h2 className="m-ay-0 text-ay-lg font-semibold text-ay-t">{title}</h2>
        <p className="m-ay-0 text-ay-base text-ay-m">{description}</p>
      </div>
      {children}
    </Card>
  );
}

/**
 * Organization settings (ALY-76.3, AC-02). Prototype Organization / M-Organization: tile with the initials,
 * `$ org / organization` mono line, mono title, "Organization info" and "Security" panels. Dropped: the
 * mobile "Back" pill (the shell owns navigation). Panel descriptions keep v1's copy (parity rows O10).
 */
export function OrganizationView() {
  const mobile = useIsMobile();
  const confirm = useConfirm();
  const org = useOrganizationSettings();
  const hasPasskeys = usePasskeysEnabled();
  const { tenant } = org;

  const toggleMfa = async (checked: boolean) => {
    // M-Organization asks before turning the requirement off; the desktop board flips directly.
    if (mobile && !checked) {
      const ok = await confirm({
        title: "Stop requiring 2FA?",
        description: "Members will be able to sign in with only a password. People who already set up 2FA keep it.",
        confirmLabel: "Stop requiring 2FA",
        tone: "danger",
      });
      if (!ok) return;
    }
    await org.setMfaRequired(checked);
  };

  const header = (
    <header className="flex animate-ay-rise items-end gap-ay-16 motion-reduce:animate-none">
      <span
        aria-hidden="true"
        className={`flex shrink-0 items-center justify-center rounded-ay-16 border border-ay-b2 bg-ay-as font-mono font-bold text-ay-a ${mobile ? "size-ay-tile-mobile text-ay-lg" : "size-ay-tile text-ay-2xl"}`}
      >
        {initials(tenant?.name)}
      </span>
      <div className="flex min-w-ay-0 flex-col gap-ay-10">
        <span className="font-mono text-ay-md text-ay-a">$ org / organization</span>
        <MonoTitle size={mobile ? "3xl" : "5xl"} cursor className="leading-none">
          organization
        </MonoTitle>
      </div>
    </header>
  );

  let body: ReactNode;
  if (org.error && !tenant) {
    body = <ErrorState error={org.error} context={{ operation: "organization.load" }} onRetry={() => void org.refetch()} />;
  } else if (org.isLoading) {
    body = (
      <>
        <Section title="Organization Info" description="Basic information about your organization">
          <div aria-busy="true" role="status" aria-label="Loading organization" className="flex flex-col gap-ay-12">
            <Skeleton className="h-ay-20 w-ay-nav" />
            <Skeleton className="h-ay-20 w-ay-nav-pop" />
          </div>
        </Section>
        <Section title="Security" description="Authentication and security settings">
          <div className="flex items-center justify-between gap-ay-16" aria-hidden="true">
            <Skeleton className="h-ay-32 w-ay-nav" />
            <Skeleton shape="circle" className="w-ay-32" />
          </div>
        </Section>
      </>
    );
  } else {
    body = (
      <>
        <Section title="Organization Info" description="Basic information about your organization">
          <div className="flex flex-col gap-ay-6">
            <EditableRow
              strong
              compact={mobile}
              label="Name"
              maxLength={100}
              value={tenant?.name ?? ""}
              saving={org.saving === "name"}
              onSave={(v) => org.saveField("name", v)}
            />
            <EditableRow
              compact={mobile}
              label="Description"
              maxLength={500}
              placeholder="No description"
              value={tenant?.description ?? ""}
              saving={org.saving === "description"}
              onSave={(v) => org.saveField("description", v)}
            />
          </div>
        </Section>
        <Section title="Security" description="Authentication and security settings">
          <div className="flex items-center gap-ay-16 rounded-ay-12 border border-ay-b bg-ay-r px-ay-16 py-ay-14">
            <span className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
              <label htmlFor="mfa-required" className="text-ay-base font-semibold text-ay-t">
                Require two-factor authentication
              </label>
              <span className="text-ay-md text-ay-m">
                When enabled, all users must set up MFA to access the workspace.{hasPasskeys ? " An authenticator app or a passkey is enough." : ""}
              </span>
            </span>
            <span className={`flex items-center ${mobile ? "min-h-ay-52" : ""}`}>
              <Switch
                id="mfa-required"
                checked={org.mfaRequired}
                disabled={org.mfaPending}
                onCheckedChange={(checked) => void toggleMfa(checked)}
              />
            </span>
          </div>
        </Section>
      </>
    );
  }

  return (
    <div className="relative h-full min-h-ay-0 overflow-auto">
      <div className="relative isolate flex min-h-full flex-col gap-ay-24 p-ay-16 md:px-ay-40 md:pt-ay-40">
        {mobile ? null : <DotGrid page className="-z-10" />}
        {header}
        {body}
      </div>
    </div>
  );
}
