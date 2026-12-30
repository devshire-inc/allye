import { useState, type ReactNode, type Ref } from "react";

import { ConfirmProvider, type ConfirmFn } from "@v2/ui";
import { ConfirmContext } from "@v2/ui/confirm/confirm-context";

import { Composer, type ComposerProps } from "..";
import type { HarnessSpies } from "./helpers";

// Test harness of the Composer (ALY-70.6): a caller that owns the values (controlled fields), opens the
// Composer from a button and closes it on onOpenChange(false), under the ConfirmProvider the discard
// confirmation needs. Not a test file: shared by the composer tests (helpers.ts holds the non-component
// helpers, so this file exports components only). `confirm` replaces the ConfirmProvider with a scripted
// confirmation (the internal context; test code only).

export interface HarnessProps {
  spies: HarnessSpies;
  initialOpen?: boolean;
  initialTitle?: string;
  /** Props passed over the defaults (fields, textFields, labels, error...). */
  overrides?: Partial<ComposerProps>;
  /** Without the default type/priority fields and description. */
  bare?: boolean;
  composerRef?: Ref<HTMLDivElement>;
  /** Initial value of the PRIORITY row ("" or an unknown value = no option checked). */
  initialPriority?: string;
  confirm?: ConfirmFn;
}

function Confirmations({ confirm, children }: { confirm?: ConfirmFn; children: ReactNode }) {
  if (confirm) return <ConfirmContext.Provider value={confirm}>{children}</ConfirmContext.Provider>;
  return <ConfirmProvider>{children}</ConfirmProvider>;
}

export function Harness({
  spies,
  initialOpen = false,
  initialTitle = "",
  overrides,
  bare = false,
  composerRef,
  initialPriority = "medium",
  confirm,
}: HarnessProps) {
  const [open, setOpen] = useState(initialOpen);
  const [title, setTitle] = useState(initialTitle);
  const [type, setType] = useState("functional");
  const [priority, setPriority] = useState(initialPriority);
  const [description, setDescription] = useState("");
  return (
    <Confirmations confirm={confirm}>
      <button type="button" onClick={() => setOpen(true)}>
        Open composer
      </button>
      {/* The caller closing on its own (navigation, a parent unmount), bypassing the Composer. */}
      <button type="button" onClick={() => setOpen(false)}>
        Close composer
      </button>
      <Composer
        ref={composerRef}
        open={open}
        onOpenChange={(next) => {
          spies.onOpenChange(next);
          setOpen(next);
        }}
        prompt="new spec"
        title={{ value: title, onChange: setTitle, placeholder: "Spec title" }}
        fields={
          bare
            ? []
            : [
                {
                  id: "type",
                  label: "TYPE",
                  value: type,
                  onChange: setType,
                  options: [
                    { value: "functional", label: "Functional", tone: "blue" },
                    { value: "bugfix", label: "Bugfix", tone: "red" },
                    { value: "technical", label: "Technical", tone: "cyan" },
                  ],
                },
                {
                  id: "priority",
                  label: "PRIORITY",
                  value: priority,
                  onChange: setPriority,
                  options: [
                    { value: "high", label: "High", tone: "warn" },
                    { value: "medium", label: "Medium", tone: "blue" },
                    { value: "low", label: "Low", tone: "neutral" },
                  ],
                },
              ]
        }
        textFields={
          bare ? [] : [{ id: "description", label: "Description", value: description, onChange: setDescription, placeholder: "Description (markdown)…" }]
        }
        submitLabel="Create spec"
        onSubmit={spies.onSubmit}
        {...overrides}
      />
    </Confirmations>
  );
}
