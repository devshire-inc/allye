import { useEffect, useState } from "react";

import { Button, ErrorState } from "@v2/ui";

import { useDataExport } from "./hooks/use-data-export";
import { takeReauthReturn } from "@/lib/reauth-return";
import { PanelLabel } from "./settings-ui";

/** Profile card to download all of the user's data as one JSON file (ALY-246.2, AC-01 to AC-05). */
export function ExportDataCard() {
  const { state, error, start, dialog } = useDataExport();
  const preparing = state === "preparing";
  // Back from a provider sign-in (ALY-250.2, D-103): read once, never starts the download by itself.
  const [signedInAgain, setSignedInAgain] = useState(false);
  useEffect(() => {
    if (takeReauthReturn()?.action === "export") setSignedInAgain(true);
  }, []);

  return (
    <div className="flex flex-col gap-ay-14 rounded-ay-16 border border-ay-b bg-ay-p p-ay-20">
      <PanelLabel>EXPORT MY DATA</PanelLabel>
      <div className="flex items-center gap-ay-14">
        <span id="export-data-hint" className="flex-1 text-ay-t2">
          {preparing
            ? "Preparing your export. This can take a moment."
            : "Download a copy of your account data as a JSON file."}
        </span>
        <Button
          variant="secondary"
          size="sm"
          disabled={preparing}
          aria-describedby="export-data-hint"
          onClick={() => void start()}
        >
          {preparing ? "Preparing your data..." : "Download my data"}
        </Button>
      </div>
      {signedInAgain && state === "idle" ? (
        <span role="status" className="text-ay-sm text-ay-m">
          You are signed in again. Press Download my data again.
        </span>
      ) : null}
      {state === "done" ? (
        <span role="status" className="text-ay-sm text-ay-m">
          Your data was downloaded.
        </span>
      ) : null}
      {error ? <ErrorState variant="inline" error={error} /> : null}
      {dialog}
    </div>
  );
}
