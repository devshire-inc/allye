import { useCallback, useRef, useState, type MouseEvent, type RefObject } from "react";

import { promptInstall, useInstallState, type InstallState } from "@/lib/pwa/install";

// The one press logic of the install controls (ALY-272 AC-18, AC-19, AC-20, BR-03): the Settings > Devices button
// and the More row both use it, so they act the same. `promptInstall` runs only from `onPress`, never from an
// effect. The caller owns the trigger element and renders `<InstallSheet {...sheetProps} />`.
const LABELS: Partial<Record<InstallState, string>> = { prompt: "Install Allye", ios: "How to install" };

export interface InstallAction {
  state: InstallState;
  /** Button label; null when the state offers no action. */
  label: string | null;
  /** True in the states `prompt` and `ios` only. */
  visible: boolean;
  /** The browser dialog is open; the control stays disabled until it settles. */
  pending: boolean;
  onPress: (event?: MouseEvent<HTMLElement>) => void;
  sheetProps: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    returnFocusRef: RefObject<HTMLElement | null>;
  };
}

export function useInstallAction(): InstallAction {
  const state = useInstallState();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const opener = useRef<HTMLElement | null>(null);

  const onPress = useCallback(
    (event?: MouseEvent<HTMLElement>) => {
      if (state === "ios") {
        opener.current = event?.currentTarget ?? null;
        setOpen(true);
        return;
      }
      if (state !== "prompt" || busy.current) return;
      busy.current = true;
      setPending(true);
      void promptInstall().finally(() => {
        busy.current = false;
        setPending(false);
      });
    },
    [state],
  );

  return {
    state,
    label: LABELS[state] ?? null,
    visible: state === "prompt" || state === "ios",
    pending,
    onPress,
    sheetProps: { open, onOpenChange: setOpen, returnFocusRef: opener },
  };
}
