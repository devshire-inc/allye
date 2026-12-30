// Search box state of the project tabs (ALY-72.4): the text is local so typing never waits for the URL,
// and the URL (and with it the API request) follows 300 ms after the last keystroke, as in v1
// FilterSearch. `commit` must be stable.
import { useEffect, useState } from "react";

const SEARCH_DELAY_MS = 300;

export function useDebouncedSearch(value: string | undefined, commit: (q: string | undefined) => void) {
  const [text, setText] = useState(value ?? "");
  useEffect(() => setText(value ?? ""), [value]);
  useEffect(() => {
    if ((value ?? "") === text) return;
    const timer = setTimeout(() => commit(text || undefined), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, value, commit]);
  return [text, setText] as const;
}
