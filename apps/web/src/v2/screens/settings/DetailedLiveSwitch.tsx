import { useId } from "react";

import { Card, ErrorState, Skeleton, Switch, toUserError } from "@v2/ui";

import { useDetailedLive } from "@/hooks/use-detailed-live";
import { PanelLabel, SectionHeader } from "./settings-ui";

/**
 * Consent copy (ALY-259 AC-13): only facts of ALY-257 and ALY-262. What is sent: ALY-257 D-01 (step description,
 * activity, summary, 140 characters) and ALY-262 D-02/AC-11 (session activity), D-04/AC-07/D-15 (label of at most
 * 60 characters, working folder basename only; the label is a name the user set or the coding tool's title, not
 * agent text, ALY-263 live-report.sh `lblc`). Who sees it: ALY-257 BR-04/AC-16, ALY-262 AC-05/AC-11 (the owner
 * only). Scrubbing: ALY-257 D-03/D-29, ALY-262 BR-03 (best effort, no guarantee). Stored: ALY-262 AC-03/D-11 (newest
 * 50 activity lines per step and per session), kept with the run and deleted with it 30 days after it ends
 * (ALY-257 D-09/AC-12, ALY-262 D-02/D-11). Off: ALY-257 AC-06/AC-17 and ALY-262 AC-04 (dropped at ingest, stored
 * texts and label cleared in the switch-off transaction, never resurrected). Never claim more. The Commander's lines
 * are that session activity (ALY-284 AC-55).
 */
const CONSENT = [
  "Detailed Live shows the agents' and the Commander's short action lines.",
  "When on, your paired devices send short lines written by the agent: for each agent step, a description of the task it was given, what it is doing and a summary of what it returned, and for the session, what it is doing. They also send a label that names the session (a name you set, or the title your coding tool gave the conversation), with the name of its working folder. Each line is at most 140 characters and the label at most 60. An activity line may name a file or a tool.",
  "The server scrubs them as a best effort, with no guarantee, so a secret that slips through stays visible to you for as long as the text is kept. Do not let agents put secrets in their output.",
  "Only you can see them in Allye. Allye stores them with their session: the description and summary of each step, the newest 50 activity lines of each step and of the session, and the label with the folder name. They are deleted with the session 30 days after it ends.",
  "When off, the server drops these lines on arrival and Live keeps and shows only structured details such as roles, states, task keys and result chips. Turning it off deletes every line, label and folder name already stored, and turning it on again does not bring them back.",
  "Your full prompts, full commands, file contents, tool output and folder paths are not sent, on or off. Only the short lines above are.",
] as const;

/** "Detailed Live" switch of Settings -> Devices (ALY-259 BR-10, D-48), next to the hook pairing. */
export function DetailedLiveSwitch({ mobile }: { mobile: boolean }) {
  const { value, isLoading, loadError, isSaving, saveError, setDetailedLive, refetch } = useDetailedLive();
  const switchId = useId();
  const copyId = useId();

  let control;
  if (isLoading) {
    control = (
      <span role="status" aria-label="Loading..." className="flex w-ay-32">
        <Skeleton />
      </span>
    );
  } else if (loadError) {
    control = null;
  } else {
    control = (
      <Switch
        id={switchId}
        checked={value}
        disabled={isSaving}
        aria-busy={isSaving || undefined}
        aria-describedby={copyId}
        onCheckedChange={(next) => void setDetailedLive(next)}
      />
    );
  }

  return (
    <section aria-label="Detailed Live" className="flex flex-col gap-ay-14">
      <PanelLabel>DETAILED LIVE</PanelLabel>
      <SectionHeader title="Detailed Live" subtitle="Choose what Live receives about each agent session and step of your paired devices." />
      <Card padding="24" gap="12">
        <div className={`flex items-center gap-ay-16 ${mobile ? "min-h-ay-52" : ""}`}>
          <label htmlFor={switchId} className="min-w-ay-0 flex-1 text-ay-base font-semibold text-ay-t">
            Detailed Live
          </label>
          {control}
        </div>
        {loadError ? (
          <div className="flex flex-col gap-ay-6">
            <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Detailed Live setting could not be loaded</p>
            <ErrorState
              variant="inline"
              error={toUserError(loadError, { operation: "settings.detailed-live.load" })}
              onRetry={refetch}
            />
          </div>
        ) : null}
        <div id={copyId} className="flex flex-col gap-ay-6">
          {CONSENT.map((line) => (
            <p key={line} className="m-ay-0 text-ay-md text-ay-m">
              {line}
            </p>
          ))}
        </div>
        {saveError ? (
          <div className="flex flex-col gap-ay-6">
            <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Detailed Live could not be saved</p>
            <ErrorState variant="inline" error={toUserError(saveError, { operation: "settings.detailed-live" })} />
          </div>
        ) : null}
      </Card>
    </section>
  );
}
