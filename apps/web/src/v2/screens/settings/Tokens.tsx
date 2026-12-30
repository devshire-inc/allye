import { format, formatDistanceToNow } from "date-fns";
import { useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  EmptyState,
  ErrorState,
  Pill,
  RowMenu,
  Table,
  notifyError,
  toast,
  useConfirm,
  type PillTone,
  type TableColumn,
} from "@v2/ui";

import { calculatePatStatus, PAT_STATUS_CONFIG } from "@/types/settings";
import type { TPat } from "@/types/pat.types";

import { CreateTokenDialog } from "./CreateTokenDialog";
import type { TokensState } from "./hooks/use-tokens";
import { CreateButton, SectionHeader, SectionSkeleton } from "./settings-ui";
import { ICON_INLINE, ICON_EMPTY } from "./icon-sizes";

const STATUS_TONE: Record<string, PillTone> = { active: "green", expiring: "warn", expired: "red", inactive: "neutral" };

const prefixOf = (pat: TPat) => `pat_${pat.prefix}...`;
const expiresOf = (pat: TPat) => (pat.expires_at ? format(new Date(pat.expires_at), "MMM d, yyyy") : "Never");
const lastUsedOf = (pat: TPat) =>
  pat.last_used_at ? formatDistanceToNow(new Date(pat.last_used_at), { addSuffix: true }) : "Never";

function StatusPill({ pat }: { pat: TPat }) {
  const status = calculatePatStatus(pat);
  return (
    <Pill size="sm" tone={STATUS_TONE[status]}>
      {PAT_STATUS_CONFIG[status].label}
    </Pill>
  );
}

function ScopeChips({ pat }: { pat: TPat }) {
  if (!pat.legacy && pat.scopes.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-ay-4">
      {pat.legacy ? (
        <Pill size="sm" tone="warn">
          Legacy · full access
        </Pill>
      ) : null}
      {pat.scopes.map((scope) => (
        <code key={scope} className="rounded-ay-8 border border-ay-b bg-ay-bg px-ay-6 py-ay-2 font-mono text-ay-xs text-ay-t2">
          {scope}
        </code>
      ))}
    </span>
  );
}

/** Tokens tab (S3 to S9, AC-06): list, create with one-time reveal, copy prefix and revoke. */
export function TokensSection({ mobile, tokens }: { mobile: boolean; tokens: TokensState }) {
  const { pats, isLoading, error, refetch, revoke } = tokens;
  const confirm = useConfirm();
  const [createOpen, setCreateOpen] = useState(false);

  const copyPrefix = async (pat: TPat) => {
    try {
      await navigator.clipboard.writeText(prefixOf(pat));
      toast.success("Token prefix copied");
    } catch (failure) {
      notifyError(failure, { operation: "settings.pat.copy-prefix", entityKey: pat.id });
    }
  };

  const revokeToken = async (pat: TPat) => {
    const ok = await confirm({
      title: "Revoke Token?",
      description: `This will permanently revoke ${pat.name}. Any applications using this token will lose access. This action cannot be undone.`,
      confirmLabel: "Revoke Token",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await revoke(pat.id);
      toast.success("Token revoked successfully");
    } catch (failure) {
      notifyError(failure, { operation: "settings.pat.revoke", entityKey: pat.id });
    }
  };

  const menu = (pat: TPat) => (
    <RowMenu
      label={`Actions for ${pat.name}`}
      items={[
        { id: "copy", label: "Copy prefix", icon: <PixelIcon name="copy" size={ICON_INLINE} />, onSelect: () => void copyPrefix(pat) },
        { id: "revoke", label: "Revoke", icon: <PixelIcon name="trash" size={ICON_INLINE} />, danger: true, onSelect: () => void revokeToken(pat) },
      ]}
    />
  );

  const create = (
    <CreateButton mobile={mobile} onClick={() => setCreateOpen(true)}>
      + create token
    </CreateButton>
  );
  const header = (
    <SectionHeader
      title="Personal Access Tokens"
      subtitle={
        pats.length === 0 ? "Tokens for API access and integrations" : `${pats.length} token${pats.length === 1 ? "" : "s"} created`
      }
      action={mobile ? undefined : create}
    />
  );

  let body;
  if (isLoading) {
    body = <SectionSkeleton />;
  } else if (error) {
    body = <ErrorState error={error} context={{ operation: "settings.pat.list" }} onRetry={refetch} />;
  } else if (pats.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name="key" size={ICON_EMPTY} />}
        title="No tokens created yet"
        description="Create a personal access token for API or CLI access"
        action={<Button onClick={() => setCreateOpen(true)}>Create your first token</Button>}
      />
    );
  } else if (mobile) {
    body = (
      <ul className="m-ay-0 flex list-none flex-col gap-ay-10 p-ay-0">
        {pats.map((pat) => (
          <li key={pat.id} className="flex flex-col gap-ay-8 rounded-ay-16 border border-ay-b bg-ay-p p-ay-12">
            <div className="flex items-center gap-ay-8">
              <span className="min-w-0 flex-1 truncate font-semibold text-ay-t">{pat.name}</span>
              <StatusPill pat={pat} />
              {menu(pat)}
            </div>
            <div className="flex items-center gap-ay-8 text-ay-sm text-ay-m">
              <code className="rounded-ay-8 border border-ay-b bg-ay-bg px-ay-6 py-ay-2 font-mono text-ay-t2">{prefixOf(pat)}</code>
              <button type="button" className="text-ay-a" onClick={() => void copyPrefix(pat)}>
                copy
              </button>
              <span className="flex-1" />
              <span className="truncate">{[pat.source, lastUsedOf(pat)].filter(Boolean).join(" · ")}</span>
            </div>
            <ScopeChips pat={pat} />
            <span className="text-ay-sm text-ay-m">{`Expires: ${expiresOf(pat)}`}</span>
          </li>
        ))}
      </ul>
    );
  } else {
    const columns: TableColumn<TPat>[] = [
      {
        id: "name",
        header: "name",
        cell: (pat) => (
          <span className="flex flex-col">
            <span className="truncate font-semibold text-ay-t">{pat.name}</span>
            {pat.source ? <span className="truncate font-mono text-ay-xs text-ay-m">{pat.source}</span> : null}
          </span>
        ),
      },
      {
        id: "token",
        header: "token",
        width: "xl",
        cell: (pat) => (
          <code className="rounded-ay-8 border border-ay-b bg-ay-bg px-ay-8 py-ay-2 font-mono text-ay-sm text-ay-t2">{prefixOf(pat)}</code>
        ),
      },
      { id: "scopes", header: "scopes", width: "xl", cell: (pat) => <ScopeChips pat={pat} /> },
      { id: "status", header: "status", width: "md", cell: (pat) => <StatusPill pat={pat} /> },
      { id: "expires", header: "expires", width: "md", cell: (pat) => <span className="text-ay-t2">{expiresOf(pat)}</span> },
      { id: "used", header: "last used", width: "lg", cell: (pat) => <span className="text-ay-m">{lastUsedOf(pat)}</span> },
      { id: "actions", header: "", width: "xs", cell: (pat) => menu(pat) },
    ];
    body = (
      <Table
        aria-label="Personal access tokens"
        className="overflow-hidden rounded-ay-16 border border-ay-b bg-ay-p"
        columns={columns}
        rows={pats}
        rowHeight={52}
        getRowKey={(pat) => pat.id}
      />
    );
  }

  return (
    <section className="flex max-w-5xl animate-ay-rise flex-col gap-ay-16 motion-reduce:animate-none">
      {header}
      {body}
      {mobile ? create : null}
      <CreateTokenDialog open={createOpen} onOpenChange={setCreateOpen} />
    </section>
  );
}
