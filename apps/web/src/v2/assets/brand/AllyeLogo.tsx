import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import {
  ANTENNA,
  CURSOR,
  FLAME_FRAMES,
  GLINT,
  GLINT_OPACITY,
  JETS,
  LOGO_BODY_NO_TIP,
  LOGO_UNIT,
  PIXEL,
  LOGO_ICON_INNER_PERCENT,
  LOGO_VIEWBOX,
  SCAN,
  SPARKS,
  VISOR,
  WORDMARK,
} from "./logo-body";
import { TYPE_SCALE } from "@v2/tokens/scales";
import { snapWordSize } from "./snap";
import "./AllyeLogo.css";

// AllyeLogo (ALY-68.8, BR-09, D-04): pixel alien 13x12. Variants mark | lockup | appicon, motions
// none | idle | thrusters | launch. Colors only through ay tokens; `prefers-reduced-motion` forces none.

export type AllyeLogoVariant = "mark" | "lockup" | "appicon";
export type AllyeLogoMotion = "none" | "idle" | "thrusters" | "launch";
export type AllyeLogoSize = 16 | 20 | 24 | 28 | 32 | 40 | 52;

export interface AllyeLogoProps {
  variant?: AllyeLogoVariant;
  motion?: AllyeLogoMotion;
  /** One-shot lift-off (prototype boolean); same as `motion="launch"`. */
  launch?: boolean;
  /** Mark height as a spacing-scale step. */
  size?: AllyeLogoSize;
  /** Visor cursor and wordmark underscore blink. */
  blink?: boolean;
  /** Wordmark type step (name or scale value, snapped); default 0.8 x size snapped to the scale. */
  wordSize?: AllyeLogoWordSize | number;
  /** Accessible name (default "Allye"). */
  title?: string;
  /** Decorative use: hidden from assistive tech. */
  decorative?: boolean;
  className?: string;
}

export type AllyeLogoWordSize = keyof typeof TYPE_SCALE;

/** Per size step: mark height class, tile, gap (0.28 x size snapped to the spacing scale) and tile radius
 *  (0.24 x size snapped to the nearest radius step). */
const SIZES: Record<AllyeLogoSize, { h: string; tile: string; gap: string; radius: string }> = {
  16: { h: "h-ay-16", tile: "h-ay-16 w-ay-16", gap: "gap-ay-4", radius: "rounded-ay-4" },
  20: { h: "h-ay-20", tile: "h-ay-20 w-ay-20", gap: "gap-ay-6", radius: "rounded-ay-4" },
  24: { h: "h-ay-24", tile: "h-ay-24 w-ay-24", gap: "gap-ay-6", radius: "rounded-ay-4" },
  28: { h: "h-ay-28", tile: "h-ay-28 w-ay-28", gap: "gap-ay-8", radius: "rounded-ay-8" },
  32: { h: "h-ay-32", tile: "h-ay-32 w-ay-32", gap: "gap-ay-8", radius: "rounded-ay-8" },
  40: { h: "h-ay-40", tile: "h-ay-40 w-ay-40", gap: "gap-ay-12", radius: "rounded-ay-8" },
  52: { h: "h-ay-52", tile: "h-ay-52 w-ay-52", gap: "gap-ay-14", radius: "rounded-ay-12" },
};

const WORD_CLASS: Record<AllyeLogoWordSize, string> = {
  "2xs": "text-ay-2xs",
  xs: "text-ay-xs",
  sm: "text-ay-sm",
  md: "text-ay-md",
  base: "text-ay-base",
  lg: "text-ay-lg",
  xl: "text-ay-xl",
  "2xl": "text-ay-2xl",
  "3xl": "text-ay-3xl",
  "4xl": "text-ay-4xl",
  "5xl": "text-ay-5xl",
};

const FILL = {
  a: "fill-ay-a",
  bg: "fill-ay-bg",
  t: "fill-ay-t",
  g: "fill-ay-g",
  warn: "fill-ay-warn",
  red: "fill-ay-red",
} as const;

/** Visor cursor / wordmark underscore cycle: visible 55% of 1.1s, hidden 45% (prototype `blink`). */
const BLINK_ON_MS = 605;
const BLINK_OFF_MS = 495;
const LETTERS = WORDMARK.split("");

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    setReduced(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);
  return reduced;
}

function Mark({ className, style, blinkOn }: { className?: string; style?: CSSProperties; blinkOn: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox={LOGO_VIEWBOX}
      shapeRendering="crispEdges"
      className={className}
      style={style}
      data-part="mark"
    >
      <g className="ay-logo-lift">
        <g className="ay-logo-bob">
          <path d={LOGO_BODY_NO_TIP} className={FILL.a} />
          <rect className={`ay-logo-tip ${FILL.a}`} {...ANTENNA} />
          <rect className={FILL.bg} {...VISOR} />
          <rect className={`ay-logo-scan ${FILL.t}`} {...SCAN} />
          <rect className={FILL.t} {...GLINT} opacity={GLINT_OPACITY} />
          <rect
            className={`ay-logo-cursor ${FILL.g}`}
            data-cursor={blinkOn ? "on" : "off"}
            {...CURSOR}
          />
          <g className="ay-logo-jets">
            {JETS.map((jet) =>
              FLAME_FRAMES.map((frame, f) => (
                <g
                  key={`${jet.x}-${f}`}
                  className={`ay-logo-f${f + 1}`}
                  style={{ animationDelay: `${jet.delay}s` }}
                >
                  {frame.map((r) => (
                    <rect
                      key={r.dy}
                      x={jet.x}
                      y={jet.y + r.dy}
                      width={PIXEL}
                      height={r.height}
                      className={FILL[r.color]}
                    />
                  ))}
                </g>
              )),
            )}
            {SPARKS.map((s) => (
              <rect
                key={`${s.x}-${s.y}`}
                className={`ay-logo-spark ${FILL.warn}`}
                x={s.x}
                y={s.y}
                width={PIXEL}
                height={PIXEL}
                style={{ animationDelay: `${s.delay}s` }}
              />
            ))}
          </g>
        </g>
      </g>
    </svg>
  );
}

export function AllyeLogo({
  variant = "mark",
  motion = "idle",
  launch = false,
  size = 52,
  blink = true,
  wordSize,
  title = "Allye",
  decorative = false,
  className = "",
}: AllyeLogoProps) {
  const reduced = useReducedMotion();
  const requested: AllyeLogoMotion = launch ? "launch" : motion;
  const effective: AllyeLogoMotion = reduced ? "none" : requested;
  // Prototype classes: `m-<motion>` (+ `launch`). Idle effects (antenna pulse, scan, shimmer, blink,
  // hover retype) follow the REQUESTED base motion, so `launch` over motion none stays calm.
  // motion="launch" is launch over idle. Reduced motion forces none (AC-09).
  const base: Exclude<AllyeLogoMotion, "launch"> = motion === "launch" ? "idle" : motion;
  const isLaunch = launch || motion === "launch";
  const idle = !reduced && base !== "none";
  const blinks = idle && blink;

  const [hover, setHover] = useState(false);
  const [cursorOn, setCursorOn] = useState(true);

  // One blink clock drives the visor cursor and the wordmark underscore together.
  useEffect(() => {
    setCursorOn(true);
    if (!blinks) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const step = (on: boolean) => {
      timer = setTimeout(() => {
        setCursorOn(!on);
        step(!on);
      }, on ? BLINK_ON_MS : BLINK_OFF_MS);
    };
    step(true);
    return () => clearTimeout(timer);
  }, [blinks]);

  const dims = SIZES[size];
  const wordStep: AllyeLogoWordSize =
    typeof wordSize === "string" ? wordSize : snapWordSize(wordSize ?? size * 0.8);

  const a11y = decorative ? { "aria-hidden": true } : { role: "img", "aria-label": title };
  const wrapper = `ay-logo inline-flex items-center ${variant === "lockup" ? dims.gap : ""} ${className}`.trim();

  return (
    <span
      {...a11y}
      className={wrapper}
      data-variant={variant}
      data-motion={effective}
      data-idle={idle ? "true" : "false"}
      data-launch={!reduced && isLaunch ? "true" : "false"}
      data-hover={hover ? "true" : "false"}
      data-cursor={cursorOn ? "on" : "off"}
      style={{ "--ay-logo-u": LOGO_UNIT } as CSSProperties}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {variant === "appicon" ? (
        <span
          className={`flex items-center justify-center bg-ay-p ring-1 ring-inset ring-ay-b2 ${dims.tile} ${dims.radius}`}
          data-part="tile"
        >
          <Mark blinkOn={cursorOn} className="block h-auto" style={{ width: LOGO_ICON_INNER_PERCENT }} />
        </span>
      ) : (
        <Mark blinkOn={cursorOn} className={`block w-auto ${dims.h}`} />
      )}
      {variant === "lockup" && (
        <span
          aria-hidden="true"
          className={`ay-logo-wm font-mono font-bold leading-none text-ay-t ${WORD_CLASS[wordStep]}`}
          data-part="wordmark"
        >
          {LETTERS.map((ch, i) => {
            const underscore = ch === "_";
            const style = { "--i": i } as CSSProperties;
            return (
              <span
                key={i}
                className="ay-logo-ch"
                style={style}
              >
                <span
                  className={underscore ? "ay-logo-cursor text-ay-a" : "ay-logo-sh"}
                  data-cursor={underscore ? (blinks && !cursorOn ? "off" : "on") : undefined}
                >
                  {ch}
                </span>
              </span>
            );
          })}
        </span>
      )}
    </span>
  );
}
