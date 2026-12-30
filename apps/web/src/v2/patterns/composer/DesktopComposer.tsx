import { forwardRef } from "react";

import { Button, Dialog, DialogContent, DialogTitle, ErrorState } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import type { ComposerModel } from "./model";
import { ChoiceField, InputFieldRow, MultiField, TagsFieldRow, TextField, TitleField } from "./parts";

// Composer at md and up (ALY-70.6, AC-08, BR-06, D-06): a Dialog laid out as Composer.dc.html.
// - Panel: 720 wide, 90 from the top (top-aligned, centered), radius 20, p background, b2 border, shadow
//   `0 40px 100px shs`, overflow hidden. The ui Dialog is centered and capped at lg (512), so no Dialog
//   edit: the Dialog content becomes a fixed box from 90 below the top to 16 above the bottom (its own
//   chrome reset, `!pointer-events-none` so a click on its empty part reaches the scrim and still
//   dismisses; important, because Radix sets pointer-events inline on the layer) and the panel inside it
//   (`pointer-events-auto`, centered by mx-auto) is at most that box high (max-h-full): head and fields
//   scroll (min-h-0, overflow-y-auto), the footer stays (shrink-0). Short content leaves the panel at its
//   own height, top-aligned.
// - Head: padding 26 30 20, gap 16: the `> new <noun>` prompt (mono 13 accent) with the 8x14 accent block
//   cursor (margin-left 4), the title input, then the description textareas.
// - Fields: padding 18 30 20, b top border, background bg, gap 14; one row per pill field. The inline
//   ErrorState closes this block, right above the actions (AC-13).
// - Footer: height 60, padding 0 16 0 30, gap 16, b top border: hints (mono 11 muted), Cancel (h36, 0 14,
//   radius 10, b2 border, t2 13px) and the primary action (h36, 0 16, radius 10, a background, ai text, 700
//   13px) with the ⌘↵ hint.
// Normalized: radius 20 -> 16; padding 26 -> 24, 30 -> 28, 18 -> 16; button radius 10 -> 12 (Button md).
// Added: the height cap and the scroll region (the prototype panel clips with overflow hidden). The panel
// takes the caller's className; the ref and the dialog role stay on the Dialog content (the fixed box).

export const DesktopComposer = forwardRef<HTMLDivElement, { model: ComposerModel; open: boolean; className?: string }>(
  function DesktopComposer({ model, open, className }, ref) {
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) model.requestClose();
        }}
      >
        <DialogContent
          ref={ref}
          aria-describedby={undefined}
          onOpenAutoFocus={model.onOpenAutoFocus}
          onCloseAutoFocus={model.onCloseAutoFocus}
          className="fixed inset-x-ay-0 bottom-ay-16 top-ay-composer-top flex max-w-none flex-col gap-ay-0 border-0 bg-transparent p-ay-0 shadow-none !pointer-events-none"
        >
          <div
            data-part="composer-panel"
            className={cn(
              "pointer-events-auto mx-auto flex max-h-full w-full max-w-ay-composer flex-col overflow-hidden rounded-ay-16 border border-ay-b2 bg-ay-p shadow-ay-modal",
              className,
            )}
          >
            <form
              ref={model.formRef}
              noValidate
              aria-busy={model.submitting || undefined}
              onSubmit={model.onFormSubmit}
              onKeyDown={model.onFormKeyDown}
              onCompositionStart={model.onFormCompositionStart}
              onCompositionEnd={model.onFormCompositionEnd}
              className="flex min-h-ay-0 flex-col"
            >
              <div data-part="composer-scroll" className="flex min-h-ay-0 flex-col overflow-y-auto">
                <div className="flex flex-col gap-ay-16 px-ay-28 pb-ay-20 pt-ay-24">
                  <DialogTitle className="font-mono text-ay-md font-normal tracking-normal text-ay-a">
                    <span aria-hidden="true">{"> "}</span>
                    {model.prompt}
                    <span
                      aria-hidden="true"
                      data-part="prompt-cursor"
                      className="ml-ay-4 inline-block h-ay-14 w-ay-8 bg-ay-a align-middle"
                    />
                  </DialogTitle>
                  <TitleField ref={model.titleRef} layout="desktop" title={model.title} onEnter={model.onTitleEnter} />
                  {model.inputs.map((field) => (
                    <InputFieldRow key={field.key} field={field} />
                  ))}
                  {model.texts.map((field) => (
                    <TextField key={field.key} field={field} />
                  ))}
                </div>
                {model.choices.length + model.multis.length + model.tagFields.length > 0 || model.error ? (
                  <div className="flex flex-col gap-ay-14 border-t border-ay-b bg-ay-bg px-ay-28 pb-ay-20 pt-ay-16">
                    {model.choices.map((field) => (
                      <ChoiceField key={field.key} field={field} layout="desktop" />
                    ))}
                    {model.multis.map((field) => (
                      <MultiField key={field.key} field={field} layout="desktop" />
                    ))}
                    {model.tagFields.map((field) => (
                      <TagsFieldRow key={field.key} field={field} layout="desktop" />
                    ))}
                    {model.error ? (
                      <ErrorState
                        ref={model.errorRef}
                        tabIndex={-1}
                        variant="inline"
                        error={model.error}
                        onNavigate={model.onNavigate}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div className="flex h-ay-composer-foot shrink-0 items-center gap-ay-16 border-t border-ay-b pl-ay-28 pr-ay-16">
                {model.hints.map((hint, index) => (
                  <span key={`${index}:${hint}`} aria-hidden="true" className="font-mono text-ay-xs text-ay-m">
                    {hint}
                  </span>
                ))}
                <span className="flex-1" />
                <Button
                  variant="secondary"
                  onClick={model.requestClose}
                  className="h-ay-control px-ay-14 font-sans text-ay-md font-normal text-ay-t2 hover:text-ay-t"
                >
                  {model.cancelLabel}
                </Button>
                <Button
                  type="submit"
                  loading={model.submitting}
                  aria-keyshortcuts="Meta+Enter Control+Enter"
                  className="h-ay-control gap-ay-4 font-sans text-ay-md font-bold"
                >
                  {model.submitLabel}
                  <span aria-hidden="true">{model.submitHint}</span>
                </Button>
              </div>
            </form>
          </div>
        </DialogContent>
      </Dialog>
    );
  },
);
