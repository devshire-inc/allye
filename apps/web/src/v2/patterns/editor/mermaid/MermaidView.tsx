import { useEffect, useId, useRef, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { Button } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { renderMermaidSvg } from "./render";
import { mermaidViewStrings } from "./strings";
import { useMermaidPageTheme } from "./theme";
import { MERMAID_FALLBACK_FONT } from "./theme-config";

import type { MermaidTheme } from "../types";

// v2 Mermaid view (ALY-73.13; AC-02, AC-09, NFR-01, BR-02): renders a diagram source to a sanitized SVG, or the
// source as code when the render fails (or, with `keepLastValid`, the last valid diagram dimmed with the error
// pinned under it: ALY-138.3). Mermaid loads on first use (render.ts). Hardened mode is the KB mode:
// securityLevel strict, htmlLabels off, directives stripped, strict SVG sanitizer, `role="alert"` errors, caps.

export interface MermaidViewProps {
  code: string;
  className?: string;
  /** Shows a Code / Preview toggle (only while there is a rendered diagram or an error to leave). */
  showToggle?: boolean;
  /** KB hardening (default off: the historical behavior of the v1 viewer for trusted content). */
  hardened?: boolean;
  /** Caps (Mermaid config `maxTextSize` / `maxEdges`). */
  maxTextSize?: number;
  maxEdges?: number;
  /** Diagram colour mode (Mermaid `darkMode` only: colours always follow the page tokens); default: the page theme. */
  theme?: MermaidTheme;
  /**
   * Editing mode (ALY-138.3; D-04, BR-03, BR-06): on an error keep the last valid, already SANITIZED SVG (dimmed)
   * and pin the error under it instead of showing the source as code. Default off: the read-only viewer shows the
   * source as code with the error, as before.
   */
  keepLastValid?: boolean;
}

let renderCounter = 0;

// Surface dots (ALY-255 AC-19, amended D-15): DotGrid's page grid (tone b, 22 tile, a dot of 14% of the tile's
// closest-side radius) drawn as an inline SVG pattern, because DotGrid's inline style attribute is refused by the
// KB security suite (no style attribute in a KB page body). Unitless SVG numbers.
const DOT_TILE = 22;
const DOT_SHARE = 0.14;
const DOT_RADIUS = (DOT_TILE / 2) * DOT_SHARE;

function SurfaceDots() {
  const id = `ay-mermaid-dots-${useId().replace(/[^\w-]/g, "")}`;
  return (
    <svg data-ay-mermaid-grid="" aria-hidden="true" focusable="false" className="pointer-events-none absolute inset-0 -z-10 h-full w-full">
      <defs>
        <pattern id={id} patternUnits="userSpaceOnUse" width={DOT_TILE} height={DOT_TILE}>
          <circle cx={DOT_TILE / 2} cy={DOT_TILE / 2} r={DOT_RADIUS} fill="var(--ay-b)" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

const PRE = "m-ay-0 overflow-x-auto p-ay-16 font-mono text-ay-sm text-ay-t2";

export function MermaidView({
  code,
  className,
  showToggle = false,
  hardened = false,
  maxTextSize,
  maxEdges,
  theme,
  keepLastValid = false,
}: MermaidViewProps) {
  const [svg, setSvg] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [showCode, setShowCode] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Only visible diagrams render (AC-06). Without IntersectionObserver (jsdom) the diagram counts as visible.
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const { palette, mode } = useMermaidPageTheme(theme);

  useEffect(() => {
    const element = rootRef.current;
    if (typeof IntersectionObserver === "undefined" || !element) return undefined;
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) setVisible(last.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!visible) return undefined;
    if (!code.trim()) {
      setError(mermaidViewStrings.empty);
      if (!keepLastValid) setSvg("");
      return undefined;
    }
    if (maxTextSize !== undefined && code.length > maxTextSize) {
      setError(mermaidViewStrings.tooLarge(maxTextSize));
      if (!keepLastValid) setSvg("");
      return undefined;
    }
    renderCounter += 1;
    const id = `mermaid-${renderCounter}-${Math.random().toString(36).slice(2, 8)}`;
    // D-12: the root carries `font-mono`; Mermaid measures labels with the font it is given.
    const root = rootRef.current;
    const fontFamily = (root && window.getComputedStyle(root).fontFamily.trim()) || MERMAID_FALLBACK_FONT;
    renderMermaidSvg({ code, id, palette, mode, fontFamily, hardened, maxTextSize, maxEdges }).then(
      (rendered) => {
        if (cancelled) return;
        setSvg(rendered);
        setError(null);
      },
      (reason: unknown) => {
        if (cancelled) return;
        setError(reason instanceof Error && reason.message ? reason.message : mermaidViewStrings.failed);
        if (!keepLastValid) setSvg("");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [code, visible, palette, mode, hardened, maxTextSize, maxEdges, keepLastValid]);

  const pinned = keepLastValid;
  const asCode = !pinned && (showCode || error !== null);
  const errorLine = error ? (
    <div role={hardened ? "alert" : undefined} data-ay-mermaid-error="" className={cn("flex items-center gap-ay-8 text-ay-sm text-ay-warn", pinned ? "px-ay-16 pb-ay-12" : "mb-ay-8")}>
      <PixelIcon name="warning" />
      <span>{error}</span>
    </div>
  ) : null;
  return (
    <div
      ref={rootRef}
      data-ay-mermaid=""
      data-state={error ? "error" : showCode ? "code" : "preview"}
      className={cn("relative isolate overflow-hidden rounded-ay-16 border border-ay-b bg-ay-bg font-mono", className)}
    >
      {/* AC-19, D-15: the canvas frame's dots, a decorative layer behind the diagram (not behind the code fallback). */}
      {asCode ? null : <SurfaceDots />}
      {showToggle && !error ? (
        <div className="absolute right-ay-8 top-ay-8 z-10">
          <Button variant="ghost" size="sm" aria-pressed={showCode} onClick={() => setShowCode((value) => !value)}>
            {showCode ? mermaidViewStrings.showPreview : mermaidViewStrings.showCode}
          </Button>
        </div>
      ) : null}
      {pinned ? null : errorLine}
      {asCode ? (
        <pre className={PRE}>
          <code>{code}</code>
        </pre>
      ) : pinned ? (
        <>
          {svg ? (
            <div
              data-ay-mermaid-svg=""
              className={cn("flex justify-center overflow-x-auto p-ay-16", error && "opacity-50")}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : (
            <div data-ay-mermaid-svg="" className="p-ay-16" />
          )}
          {errorLine}
        </>
      ) : (
        <div data-ay-mermaid-svg="" className="flex justify-center overflow-x-auto p-ay-16" dangerouslySetInnerHTML={{ __html: svg }} />
      )}
    </div>
  );
}
