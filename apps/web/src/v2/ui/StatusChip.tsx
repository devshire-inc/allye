import { cva } from "class-variance-authority";
import { forwardRef } from "react";

import {
  EPIC_STATUS_CONFIG,
  PROJECT_STATUS_CONFIG,
  SPEC_STATUS_CONFIG,
  TASK_STATUS_CONFIG,
} from "@/lib/projects/constants";

import { cn } from "./cn";
import { Pill } from "./Pill";
import { statusTone, type EntityType, type ToneToken } from "./status-tone";

const LABELS: Record<EntityType, Record<string, { label: string }>> = {
  spec: SPEC_STATUS_CONFIG,
  task: TASK_STATUS_CONFIG,
  epic: EPIC_STATUS_CONFIG,
  project: PROJECT_STATUS_CONFIG,
};

// Text-only appearance (P-Tasks l.312): colored 11px / 600 text, no dot.
const text = cva("text-ay-xs font-semibold", {
  variants: {
    tone: {
      neutral: "text-ay-m",
      accent: "text-ay-a",
      green: "text-ay-g",
      blue: "text-ay-blue",
      warn: "text-ay-warn",
      red: "text-ay-red",
      violet: "text-ay-vio",
      cyan: "text-ay-cyan",
    },
  },
});

export interface StatusChipProps {
  entity: EntityType;
  status: string;
  appearance?: "pill" | "text";
  className?: string;
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export const StatusChip = forwardRef<HTMLSpanElement, StatusChipProps>(function StatusChip(
  { entity, status, appearance = "pill", className },
  ref,
) {
  const known = own(statusTone, entity);
  const tones = known ? (statusTone[entity] as Record<string, ToneToken>) : {};
  const tone: ToneToken = own(tones, status) ? tones[status] : "neutral";
  const labels = known ? LABELS[entity] : {};
  const label = own(labels, status) ? labels[status].label : String(status);
  if (appearance === "text") {
    return (
      <span ref={ref} data-tone={tone} className={cn(text({ tone }), className)}>
        {label}
      </span>
    );
  }
  return (
    <Pill ref={ref} tone={tone} size="sm" className={className}>
      {label}
    </Pill>
  );
});
