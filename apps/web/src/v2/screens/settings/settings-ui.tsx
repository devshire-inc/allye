import type { ReactNode } from "react";

import { Button, Skeleton } from "@v2/ui";

/** Prototype Settings: "// LABEL" mono 12 muted card caption. */
export function PanelLabel({ children }: { children: string }) {
  return <span className="font-mono text-ay-sm text-ay-m">{`// ${children}`}</span>;
}

/** Section title row: bold 16 title, muted subtitle, create action on the right (full width on phones). */
export function SectionHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-end gap-ay-12">
      <div className="flex min-w-0 flex-1 flex-col gap-ay-4">
        <h2 className="m-ay-0 text-ay-lg font-semibold text-ay-t">{title}</h2>
        <p className="m-ay-0 text-ay-base text-ay-m">{subtitle}</p>
      </div>
      {action}
    </div>
  );
}

/** Prototype primary create button: mono bold 12; phones get the full-width 50 -> 52 button (M-Settings). */
export function CreateButton({
  children,
  onClick,
  mobile,
}: {
  children: string;
  onClick: () => void;
  mobile?: boolean;
}) {
  return (
    <Button
      onClick={onClick}
      size={mobile ? "lg" : "md"}
      className={mobile ? "w-full font-mono" : "font-mono"}
    >
      {children}
    </Button>
  );
}

/** Label/value row of the profile cards (prototype 110px label column, the `panel-label` size). */
export function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-ay-12 text-ay-md">
      <span className="w-ay-panel-label shrink-0 text-ay-m">{label}</span>
      <span className="min-w-0 flex-1 text-ay-t">{children}</span>
    </div>
  );
}

/** Loading placeholder of a section whose query is (re)fetching without data. */
export function SectionSkeleton() {
  return (
    <div role="status" aria-label="Loading..." className="flex flex-col gap-ay-12">
      <Skeleton shape="block" />
      <Skeleton shape="block" />
    </div>
  );
}
