import { Pill } from "@v2/ui";

import { methodTone } from "./tones";

/** HTTP method of an endpoint (v1 `MethodBadge`), a Pill with the method's token tone. */
export function MethodBadge({ method }: { method: string }) {
  return (
    <Pill size="sm" tone={methodTone(method)} className="font-mono font-bold uppercase">
      {method.toUpperCase()}
    </Pill>
  );
}
