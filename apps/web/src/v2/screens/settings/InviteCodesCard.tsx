import { format, isValid } from "date-fns";

import { PixelIcon } from "@v2/assets";
import { EmptyState, ErrorState, IconButton, Pill, notifyError, toast } from "@v2/ui";

import { isElectron } from "@/lib/desktop";

import { ICON_INLINE } from "./icon-sizes";
import { PanelLabel, SectionSkeleton } from "./settings-ui";
import { useInviteCodes } from "./use-invite-codes";

/** A shareable link needs an http(s) page origin; Electron (file:, custom scheme) has none. */
const canShareLink = () => !isElectron() && /^https?:$/.test(window.location.protocol);

const usedOn = (value: string | null) => {
  const date = value ? new Date(value) : null;
  return date && isValid(date) ? format(date, "MMM d, yyyy") : null;
};

/** Absolute share link (D-67): origin + router base + /redeem-invite. A relative base falls back to /hq. */
function inviteLink(code: string): string {
  const base = import.meta.env.BASE_URL;
  const prefix = base.startsWith("/") ? base.replace(/\/$/, "") : "/hq";
  return `${window.location.origin}${prefix}/redeem-invite?code=${encodeURIComponent(code)}`;
}

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch (failure) {
    notifyError(failure, { operation: "settings.invite-codes.copy" });
  }
}

/** Settings > Profile card (AC-10, BR-08, D-68): the signed-in user's invite codes, copyable while available. */
export function InviteCodesCard() {
  const { codes, isLoading, error, refetch } = useInviteCodes();

  let body;
  if (isLoading) {
    body = <SectionSkeleton />;
  } else if (error) {
    body = <ErrorState variant="inline" error={error} context={{ operation: "settings.invite-codes.list" }} onRetry={refetch} />;
  } else if (codes.length === 0) {
    body = <EmptyState title="No invite codes yet" />;
  } else {
    body = (
      <ul className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
        {codes.map((entry) => (
          <li key={entry.code} className="flex items-center gap-ay-8">
            <span className="font-mono text-ay-md text-ay-t">{entry.code}</span>
            {entry.status === "available" ? (
              <>
                <Pill size="sm" tone="green">
                  available
                </Pill>
                <span className="flex-1" />
                <IconButton
                  label={`Copy invite code ${entry.code}`}
                  size="sm"
                  icon={<PixelIcon name="copy" size={ICON_INLINE} />}
                  onClick={() => void copy(entry.code, "Invite code copied")}
                />
                {canShareLink() ? (
                  <IconButton
                    label={`Copy invite link ${entry.code}`}
                    size="sm"
                    icon={<PixelIcon name="link" size={ICON_INLINE} />}
                    onClick={() => void copy(inviteLink(entry.code), "Invite link copied")}
                  />
                ) : null}
              </>
            ) : (
              <>
                <Pill size="sm" tone="neutral">
                  used
                </Pill>
                <span className="flex-1 text-right text-ay-sm text-ay-m">
                  {usedOn(entry.usedAt)}
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="flex flex-col gap-ay-14 rounded-ay-16 border border-ay-b bg-ay-p p-ay-20">
      <PanelLabel>INVITE CODES</PanelLabel>
      <span className="text-ay-t2">Share a code with someone you want to invite.</span>
      {body}
    </div>
  );
}
