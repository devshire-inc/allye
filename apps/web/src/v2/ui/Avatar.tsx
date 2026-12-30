import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, useState, type HTMLAttributes } from "react";

import { PixelIcon } from "@v2/assets";

import { cn } from "./cn";

// Prototype avatars (P-Task l.306/332): round, as background, a text, 9-10px bold initials;
// 22/26 -> 24 (md). Unassigned: dashed 1px b2 border, muted "?", no background. System: glyph on r.
const avatar = cva(
  "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-ay-pill font-bold",
  {
    variants: {
      size: {
        sm: "h-ay-20 w-ay-20 text-ay-2xs",
        md: "h-ay-24 w-ay-24 text-ay-2xs",
        lg: "h-ay-32 w-ay-32 text-ay-sm",
        xl: "h-ay-40 w-ay-40 text-ay-base",
      },
      variant: {
        person: "bg-ay-as text-ay-a",
        unassigned: "border border-dashed border-ay-b2 text-ay-m",
        system: "bg-ay-r text-ay-a",
      },
    },
    defaultVariants: { size: "md", variant: "person" },
  },
);

export interface AvatarProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, "children" | "dangerouslySetInnerHTML">,
    Omit<VariantProps<typeof avatar>, "variant"> {
  /** Person name: accessible name and source of the initials. Blank means unassigned. */
  name: string;
  src?: string | null;
  /** Defaults to `person`, or `unassigned` when the name is blank. */
  variant?: "person" | "unassigned" | "system";
}

const GLYPH_SIZE = 12 as const;
const INVISIBLE = /[\p{Cf}\p{Cc}]/gu;

function initials(name: string | null | undefined): string {
  const parts = (name ?? "").replace(INVISIBLE, "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = Array.from(parts[0])[0] ?? "";
  const last = parts.length > 1 ? (Array.from(parts[parts.length - 1])[0] ?? "") : "";
  return Array.from(first + last).slice(0, 2).join("").toUpperCase();
}

/** https, same-origin relative paths, blob: and data:image/ only. */
function safeSrc(src: string | null | undefined): string | null {
  if (!src) return null;
  const s = src.trim();
  if (/^https:\/\//i.test(s) || /^blob:/i.test(s) || /^data:image\//i.test(s)) return s;
  if (s.startsWith("//") || s.startsWith("\\")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  return s;
}

export const Avatar = forwardRef<HTMLSpanElement, AvatarProps>(function Avatar(
  { name, src, size, variant, className, ...rest },
  ref,
) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const label = (name ?? "").replace(INVISIBLE, "").trim();
  const kind = variant ?? (label ? "person" : "unassigned");
  const url = kind === "person" ? safeSrc(src) : null;
  const showImage = url !== null && failedSrc !== url;
  return (
    <span
      ref={ref}
      {...rest}
      role="img"
      aria-label={label || "Unassigned"}
      className={cn(avatar({ size, variant: kind }), className)}
    >
      {showImage ? (
        <img
          src={url}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={() => setFailedSrc(url)}
        />
      ) : kind === "system" ? (
        <PixelIcon name="star" size={GLYPH_SIZE} />
      ) : kind === "unassigned" ? (
        <span aria-hidden="true">?</span>
      ) : (
        <span aria-hidden="true">{initials(label)}</span>
      )}
    </span>
  );
});
