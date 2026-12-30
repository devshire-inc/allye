import { useId, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { CodeBlock } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { harnessGuide, SMOKE_EXPECTATION, SMOKE_PROMPT, type GuideStep } from "./harness-guides";
import type { HarnessId } from "./match-harness";
import { PULSE, stepMark, type ConnectView, type StepMark } from "./ConnectStatusFooter";

// The guide column of the connect dialog (ALY-254.3, AC-10 to AC-14, AC-16, AC-17; ALY-335): the guided setup
// card, the numbered manual steps behind the "// OR STEP BY STEP" disclosure (OpenBot has none) and the smoke
// prompt row.
// Every string comes from harness-guides.ts and is rendered as text, never as markup.

const FAST_ICON = 12 as const;
const CHEVRON_ICON = 10 as const;
const NUMBER_BASE =
  "inline-flex h-ay-24 w-ay-24 shrink-0 items-center justify-center rounded-ay-pill border font-mono text-ay-xs font-bold";
const NUMBER_TONE: Record<StepMark, string> = {
  done: "border-ay-a bg-ay-a text-ay-ai",
  live: cn("border-ay-warn bg-ay-ws text-ay-warn", PULSE),
  idle: "border-ay-b2 bg-ay-r text-ay-t2",
};

function Step({ step, index, mark, onCopied }: { step: GuideStep; index: number; mark: StepMark; onCopied: () => void }) {
  return (
    <li className="flex gap-ay-12">
      <span aria-hidden="true" data-part="step-number" className={cn(NUMBER_BASE, NUMBER_TONE[mark])}>
        {mark === "done" ? "✓" : String(index + 1)}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-ay-6 pb-ay-4">
        <span className={cn("text-ay-base font-semibold", mark === "done" ? "text-ay-m" : "text-ay-t")}>
          <span className="sr-only">{`Step ${index + 1}${mark === "done" ? ", done" : ""}: `}</span>
          {step.title}
        </span>
        {step.description === null ? null : <span className="text-ay-md text-ay-m">{step.description}</span>}
        <CodeBlock code={step.code} onCopied={onCopied} />
      </div>
    </li>
  );
}

export interface ConnectGuideProps {
  harness: HarnessId;
  tenantName: string;
  view: ConnectView;
  /** A successful copy of any block (the dialog turns it into waiting while not connected). */
  onCopied: () => void;
}

export function ConnectGuide({ harness, tenantName, view, onCopied }: ConnectGuideProps) {
  const guide = harnessGuide(harness, tenantName);
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const fast = guide.fastPath;
  const steps = (
    <ol className="m-ay-0 flex list-none flex-col gap-ay-14 p-ay-0">
      {guide.steps.map((step, index) => (
        <Step key={step.title} step={step} index={index} mark={stepMark(view, harness, step.group)} onCopied={onCopied} />
      ))}
    </ol>
  );
  return (
    <div className="flex flex-col gap-ay-14">
      <section className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-b2 bg-ay-as p-ay-14">
        <h3 className="m-ay-0 flex items-center gap-ay-8 font-mono text-ay-sm font-bold text-ay-a">
          <PixelIcon name="bot" size={FAST_ICON} />
          {fast.title}
        </h3>
        <p className="m-ay-0 text-ay-md text-ay-t2">{fast.description}</p>
        <CodeBlock code={fast.prompt} onCopied={onCopied} />
      </section>
      {fast.disclosure === null ? null : (
        <>
          <div className="flex flex-col gap-ay-6">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={bodyId}
              onClick={() => setExpanded((value) => !value)}
              className="flex w-fit items-center gap-ay-6 py-ay-2 font-mono text-ay-2xs tracking-widest text-ay-m hover:text-ay-t focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a"
            >
              <PixelIcon name={expanded ? "chevrondown" : "chevronright"} size={CHEVRON_ICON} />
              {"// OR STEP BY STEP"}
            </button>
            <p className="m-ay-0 text-ay-md text-ay-m">{fast.disclosure}</p>
          </div>
          <div id={bodyId}>{expanded ? steps : null}</div>
        </>
      )}
      <div className="flex flex-col gap-ay-4 rounded-ay-12 border border-dashed border-ay-b2 px-ay-12 py-ay-10 text-ay-md text-ay-t2">
        <div className="flex items-center gap-ay-8">
          <span aria-hidden="true" className="font-mono text-ay-a">
            &gt;
          </span>
          <span>
            Then ask your agent: <b className="font-semibold text-ay-t">“{SMOKE_PROMPT}”</b>
          </span>
        </div>
        <span className="pl-ay-16 text-ay-sm text-ay-m">{SMOKE_EXPECTATION}</span>
      </div>
    </div>
  );
}
