import { forwardRef } from "react";

import { Button, ErrorState, Sheet, SheetCloseButton, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@v2/ui";

import type { ComposerModel } from "./model";
import { ChoiceField, InputFieldRow, MultiField, TagsFieldRow, TextField, TitleField } from "./parts";

// Composer below md (ALY-70.6, AC-08, BR-06, BR-07, D-06): a bottom Sheet laid out as the mobile "new"
// sheets (PM-Specs.dc.html `new spec`; also PM-Tasks, KB-Mobile-List, M-Todos, M-Memories): padding 10 16
// 34, top radius 24, r background, b2 top border (the Sheet's own chrome), gap 14; the `> new <noun>`
// prompt (mono 13 accent, no block cursor on mobile), the title input, one stacked group per pill field
// (mono 11 muted label above the wrapping pills, gap 8), and the full-width primary action (h50, radius 14,
// a background, ai text, 700 15px). No Cancel and no hints (none on mobile): Esc, the scrim and swipe-down
// close (bounded, ALY-176: max-h-ay-sheet with inner scroll, a pinned header with a close X and a pinned
// submit footer; the X goes through requestClose so a dirty sheet still asks first); a dirty sheet is not swipe-dismissible (the Sheet's modalRequired: a swipe snaps back, with no
// prompt) and Esc / the scrim ask first.
// Normalized: the primary action -> Button lg (52, radius 12, 14px; FilterSheet's results button), option
// pills h36 -> Pill md (32). Dropped: the 40x4 drag handle (the ui Sheet draws none; ALY-69 sheets omit it).

export const MobileComposer = forwardRef<HTMLDivElement, { model: ComposerModel; open: boolean; className?: string }>(
  function MobileComposer({ model, open, className }, ref) {
    // A dirty or submitting sheet blocks the native dismissals; Esc and the scrim then ask through
    // requestClose. A pristine one closes natively (onOpenChange), so each path asks once.
    const guarded = model.guarded;
    return (
      <Sheet
        open={open}
        modalRequired={guarded}
        onOpenChange={(next) => {
          if (!next) model.requestClose();
        }}
      >
        <SheetContent
          ref={ref}
          aria-describedby={undefined}
          onOpenAutoFocus={model.onOpenAutoFocus}
          onCloseAutoFocus={model.onCloseAutoFocus}
          onEscapeKeyDown={() => {
            if (guarded) model.requestClose();
          }}
          onPointerDownOutside={() => {
            if (guarded) model.requestClose();
          }}
          className={className}
        >
          <form
            ref={model.formRef}
            noValidate
            aria-busy={model.submitting || undefined}
            onSubmit={model.onFormSubmit}
            onKeyDown={model.onFormKeyDown}
            onCompositionStart={model.onFormCompositionStart}
            onCompositionEnd={model.onFormCompositionEnd}
            className="flex flex-col gap-ay-14"
          >
            <SheetHeader sticky className="flex-row items-center">
              <SheetTitle className="min-w-ay-0 flex-1 truncate font-mono text-ay-md font-normal tracking-normal text-ay-a">
                <span aria-hidden="true">{"> "}</span>
                {model.prompt}
              </SheetTitle>
              <SheetCloseButton />
            </SheetHeader>
            <TitleField ref={model.titleRef} layout="mobile" title={model.title} onEnter={model.onTitleEnter} />
            {model.inputs.map((field) => (
              <InputFieldRow key={field.key} field={field} />
            ))}
            {model.texts.map((field) => (
              <TextField key={field.key} field={field} />
            ))}
            {model.choices.map((field) => (
              <ChoiceField key={field.key} field={field} layout="mobile" />
            ))}
            {model.multis.map((field) => (
              <MultiField key={field.key} field={field} layout="mobile" />
            ))}
            {model.tagFields.map((field) => (
              <TagsFieldRow key={field.key} field={field} layout="mobile" />
            ))}
            {model.error ? (
              <ErrorState ref={model.errorRef} tabIndex={-1} variant="inline" error={model.error} onNavigate={model.onNavigate} />
            ) : null}
            <SheetFooter sticky>
              <Button
                type="submit"
                size="lg"
                loading={model.submitting}
                aria-keyshortcuts="Meta+Enter Control+Enter"
                className="w-full font-bold"
              >
                {model.submitLabel}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
    );
  },
);
