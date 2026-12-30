import { cva, type VariantProps } from "class-variance-authority";

// Root classes of the editor surface and the viewer (ALY-73.13; D-07: `cva` variants, tokens only). The
// prose itself is styled by styles/editor.css under `[data-ay-editor]`; the root carries the `ay-editor` class
// as well (viewer and editor share every root class: the mode only changes the outline; the minimum height of the
// EMPTY state lives in editor.css, ALY-133 BR-04) so those rules outrank the global v1 `.ProseMirror` / `.prose` rules without `!important`.
export const editorSurface = cva("ay-editor min-w-ay-0 break-words font-sans text-ay-lg text-ay-t2", {
  variants: {
    mode: {
      viewer: "",
      editor: "outline-none",
    },
  },
  defaultVariants: { mode: "viewer" },
});

export type EditorSurfaceProps = VariantProps<typeof editorSurface>;
