import { format } from "date-fns";
import { useCallback, useRef, useState, type ReactNode } from "react";

import { runWithReauthRetry, toUserError, type UserError } from "@v2/ui";

import { accountService } from "@/services/account.service";

import { useReauth } from "./use-reauth";

export type DataExportState = "idle" | "preparing" | "done" | "error";

export interface DataExport {
  state: DataExportState;
  error: UserError | null;
  start: () => Promise<void>;
  /** The re-authentication prompt: render it once next to the button. */
  dialog: ReactNode;
}

// Some browsers resolve the blob lazily after click(): keep the URL alive for a while before revoking it.
const REVOKE_DELAY_MS = 30_000;

/** Save a blob through a temporary object URL and anchor. Nothing is kept: the anchor is removed now, the URL revoked later. */
function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.hidden = true;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }
}

/** Account data export (ALY-246.2, C7a): one request per click, re-auth through the shared helper, no polling. */
export function useDataExport(): DataExport {
  const [state, setState] = useState<DataExportState>("idle");
  const [error, setError] = useState<UserError | null>(null);
  const inFlight = useRef(false);
  const { requestReauth, dialog } = useReauth({ tab: "profile", action: "export" });

  const start = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    setState("preparing");
    try {
      const { blob, filename } = await runWithReauthRetry(() => accountService.exportData(), requestReauth);
      saveBlob(blob, filename ?? `allye-export-${format(new Date(), "yyyy-MM-dd")}.json`);
      setState("done");
    } catch (failure) {
      const user = toUserError(failure, { operation: "account-export" });
      setError(user);
      setState(user ? "error" : "idle");
    } finally {
      inFlight.current = false;
    }
  }, [requestReauth]);

  return { state, error, start, dialog };
}
