import { Extension, type Editor } from "@tiptap/core";

import type { EditorServices } from "../types";

// Carries the injected services of the kb preset to its menus (ALY-73.18). The Editor mounts `<Menus editor />`
// with the editor only, so the services a menu needs (`urlPath`, the page search of the `[[` picker...) travel
// in the editor's extension storage, the one place both the preset (which receives the services) and its menus
// (which receive the editor) can reach. Read at mount, like every service an extension uses.

export interface KbServicesStorage {
  services: EditorServices;
}

export function kbServicesExtension(services: EditorServices) {
  return Extension.create<Record<string, never>, KbServicesStorage>({
    name: "v2KbServices",
    addStorage() {
      return { services };
    },
  });
}

/** The services the kb preset was built with; `{}` for an editor of another preset. */
export function kbServicesOf(editor: Editor): EditorServices {
  const storage = (editor.storage as unknown as Record<string, KbServicesStorage | undefined>).v2KbServices;
  return storage?.services ?? {};
}
