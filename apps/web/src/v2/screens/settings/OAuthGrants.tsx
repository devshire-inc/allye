import { format } from "date-fns";

import { PixelIcon } from "@v2/assets";
import { Button, Card, EmptyState, ErrorState, Pill, toast, useConfirm } from "@v2/ui";

import type { OAuthGrant } from "@/services/oauth.service";

import { useOAuthGrants } from "./hooks/use-oauth-grants";
import { ICON_EMPTY, ICON_INLINE } from "./icon-sizes";
import { InfoRow, PanelLabel, SectionHeader, SectionSkeleton } from "./settings-ui";

const formatDate = (value: string) => format(new Date(value), "MMM d, yyyy, h:mm a");

function GrantStatus({ grant }: { grant: OAuthGrant }) {
  if (grant.revokedAt) return <Pill size="sm" tone="neutral">Revoked</Pill>;
  if (Date.parse(grant.expiresAt) <= Date.now()) return <Pill size="sm" tone="neutral">Expired</Pill>;
  return <Pill size="sm" tone="green">Active</Pill>;
}

/** Connected MCP applications (S20, SE9, SE12): paginated list and revoke. v1 parity (no sessions list). */
export function OAuthGrants({ mobile }: { mobile: boolean }) {
  const state = useOAuthGrants();
  const confirm = useConfirm();
  const { grants, loading, loadError, moreError, nextCursor, loadingMore, revokeError, revokingId } = state;

  const revoke = async (grant: OAuthGrant) => {
    const ok = await confirm({
      title: "Revoke MCP connection?",
      description: `Revoke ${grant.clientName} for ${grant.tenantName}? The connection ${grant.id} will lose access, without signing you out of Allye.`,
      confirmLabel: "Revoke connection",
      tone: "danger",
    });
    if (!ok) return;
    if (await state.revoke(grant)) toast.success("MCP connection revoked");
  };

  let body;
  if (loading) {
    body = <SectionSkeleton />;
  } else if (loadError) {
    body = (
      <div className="flex flex-col gap-ay-8">
        <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Connections could not be loaded</p>
        <ErrorState variant="inline" error={loadError} onRetry={() => void state.loadInitial()} />
      </div>
    );
  } else if (grants.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name="plug" size={ICON_EMPTY} />}
        title="No connected MCP applications"
        description="Applications you authorize through MCP will appear here."
      />
    );
  } else {
    body = (
      <div className="flex flex-col gap-ay-12">
        {grants.map((grant) => (
          <Card key={grant.id} padding="24" gap="12" data-testid={`oauth-grant-${grant.id}`}>
            <div className="flex items-start gap-ay-12">
              <div className="flex min-w-0 flex-1 flex-col gap-ay-4">
                <span className="break-words text-ay-lg font-semibold text-ay-t">{grant.clientName}</span>
                <span className="break-words text-ay-sm text-ay-m">{grant.tenantName}</span>
              </div>
              <GrantStatus grant={grant} />
            </div>
            <InfoRow label="Client ID">
              <code className="break-all font-mono text-ay-sm">{grant.clientId}</code>
            </InfoRow>
            <InfoRow label="Resource">
              <code className="break-all font-mono text-ay-sm">{grant.resource}</code>
            </InfoRow>
            <InfoRow label="Scopes">
              <span className="flex flex-wrap gap-ay-6">
                {grant.scopes.map((scope) => (
                  <Pill key={scope} size="sm">
                    {scope}
                  </Pill>
                ))}
              </span>
            </InfoRow>
            <InfoRow label="Granted">
              <time dateTime={grant.createdAt}>{formatDate(grant.createdAt)}</time>
            </InfoRow>
            <InfoRow label="Expires">
              <time dateTime={grant.expiresAt}>{formatDate(grant.expiresAt)}</time>
            </InfoRow>
            {grant.revokedAt ? (
              <InfoRow label="Revoked">
                <time dateTime={grant.revokedAt}>{formatDate(grant.revokedAt)}</time>
              </InfoRow>
            ) : null}
            <InfoRow label="Connection ID">
              <code className="break-all font-mono text-ay-sm">{grant.id}</code>
            </InfoRow>
            {revokeError?.id === grant.id ? (
              <div className="flex flex-col gap-ay-6">
                <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Revocation could not be confirmed</p>
                <ErrorState variant="inline" error={revokeError.error} />
              </div>
            ) : null}
            {grant.revokedAt ? null : (
              <div className={mobile ? "flex" : "flex justify-end"}>
                <Button
                  variant="secondary"
                  className={mobile ? "w-full" : undefined}
                  loading={revokingId === grant.id}
                  disabled={revokingId !== null && revokingId !== grant.id}
                  aria-label={`Revoke ${grant.clientName} connection ${grant.id}`}
                  leadingIcon={<PixelIcon name="ban" size={ICON_INLINE} />}
                  onClick={() => void revoke(grant)}
                >
                  Revoke connection
                </Button>
              </div>
            )}
          </Card>
        ))}
        {moreError ? (
          <div className="flex flex-col gap-ay-6">
            <p className="m-ay-0 text-ay-md font-semibold text-ay-t">More connections could not be loaded</p>
            <ErrorState variant="inline" error={moreError} />
          </div>
        ) : null}
        {nextCursor ? (
          <Button variant="secondary" className="w-full" loading={loadingMore} onClick={() => void state.loadMore()}>
            {moreError ? "Retry loading more" : "Load more"}
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-label="Connected MCP applications" className="flex flex-col gap-ay-14">
      <PanelLabel>CONNECTED APPLICATIONS</PanelLabel>
      <SectionHeader
        title="Connected MCP applications"
        subtitle="Review and revoke applications that can access Allye through MCP."
      />
      {body}
    </section>
  );
}
