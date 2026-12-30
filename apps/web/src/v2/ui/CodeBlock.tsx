import { forwardRef } from "react";

import { cn } from "./cn";
import { CopyButton } from "./CopyButton";

// CodeBlock (ALY-254.1, AC-15, D-13): a mono block with a CopyButton that copies exactly `code`.
// Canvas (CaA-Desk): padding 9/9/9/12, radius 10, bg bg, border b, mono, line-height 1.55, text t2, pre-wrap +
// break-all. Normalized: padding 9 -> 8, radius 10 -> 12 (rounded-ay-12), 11.5 -> text-ay-sm (leading 1.5).

export interface CodeBlockProps {
  code: string;
  /** Accessible name of the copy button; default "Copy command". */
  copyLabel?: string;
  /** Fired once per successful copy. */
  onCopied?: () => void;
  className?: string;
}

export const CodeBlock = forwardRef<HTMLDivElement, CodeBlockProps>(function CodeBlock(
  { code, copyLabel = "Copy command", onCopied, className },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cn(
        "flex items-start gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-bg p-ay-8 pl-ay-12",
        className,
      )}
    >
      <pre className="m-ay-0 min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-ay-sm text-ay-t2">{code}</pre>
      <CopyButton text={code} label={copyLabel} onCopied={onCopied} />
    </div>
  );
});
