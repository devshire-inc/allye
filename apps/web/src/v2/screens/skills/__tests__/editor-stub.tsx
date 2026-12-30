import { forwardRef } from "react";

// jsdom stand-in for the v2 LazyEditor in screen flow tests (typing into ProseMirror needs layout jsdom lacks):
// a textarea (like the editor it shows no trailing newline) honoring the props the screens use (value, onChange, readOnly, aria-label, placeholder).
// The real editor is exercised in SkillContentField.editor.test.tsx and MemoryForm.editor.test.tsx and in patterns/editor/__tests__.
interface StubProps {
  value: string;
  onChange?: (markdown: string) => void;
  readOnly?: boolean;
  placeholder?: string;
  "aria-label"?: string;
}

export const StubEditor = forwardRef<HTMLTextAreaElement, StubProps>(function StubEditor(props, ref) {
  return (
    <textarea
      ref={ref}
      data-ay-editor="stub"
      aria-label={props["aria-label"]}
      placeholder={props.placeholder}
      disabled={props.readOnly}
      value={props.value.replace(/\n+$/, "")}
      onChange={(event) => props.onChange?.(event.target.value)}
    />
  );
});

export async function mockLazyEditor(importOriginal: () => Promise<Record<string, unknown>>) {
  return { ...(await importOriginal()), LazyEditor: StubEditor };
}
