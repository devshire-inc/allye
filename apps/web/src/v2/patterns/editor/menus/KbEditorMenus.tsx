import type { ReactElement } from "react";

import { PageLinkPicker } from "../page-links/PageLinkPicker";
import { kbServicesOf } from "../page-links/kb-services";
import { EditorMenus, type EditorMenusProps } from "./EditorMenus";

// The menus of the kb preset (ALY-73.18; AC-03, D-07): `EditorMenus` with the kb items and the `[[` picker.
// "Link to a page" in the bubble (when the page search is injected), "Copy link to heading" in the block menu
// (when `urlPath` is injected) and the picker popover mounted next to the content. The services come from the
// kb preset through the editor's extension storage (see page-links/kb-services.ts). Not exported from
// ./index: the registry imports it directly (the picker imports the menu primitives).
export function KbEditorMenus({ editor, headingLink, urlPath, onRequestPageLink, dragEnabled }: EditorMenusProps): ReactElement {
  const services = editor && !editor.isDestroyed ? kbServicesOf(editor) : {};
  const path = urlPath ?? services.urlPath;
  return (
    <>
      <EditorMenus
        editor={editor}
        urlPath={path}
        headingLink={headingLink ?? !!path}
        onRequestPageLink={onRequestPageLink ?? (services.searchPages && editor ? () => void editor.commands.openKbPageLinkPicker() : undefined)}
        dragEnabled={dragEnabled}
      />
      {editor ? <PageLinkPicker editor={editor} services={services} /> : null}
    </>
  );
}
