import { useEffect, useState, type ComponentType } from "react";

import type { ReauthPromptProps } from "./types";

/**
 * The prompt chunk (ALY-291.6; AC-21, NFR-01): the Dialog, the fields and the steps load only when the prompt
 * first opens, so a consumer such as Live gains this stub only. A failed load closes the prompt with false (the
 * caller keeps its own request and shows the REAUTH_REQUIRED copy). Never import ./ReauthPrompt statically.
 */
export function LazyReauthPrompt(props: ReauthPromptProps) {
  const { open, onClose } = props;
  const [Loaded, setLoaded] = useState<ComponentType<ReauthPromptProps> | null>(null);

  useEffect(() => {
    if (!open || Loaded) return;
    let live = true;
    import("./ReauthPrompt")
      .then((module) => live && setLoaded(() => module.ReauthPrompt))
      .catch(() => live && onClose(false));
    return () => {
      live = false;
    };
  }, [open, Loaded, onClose]);

  return Loaded ? <Loaded {...props} /> : null;
}
