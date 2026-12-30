import { createContext, useContext } from "react";

import type { ViewerAttachmentBinder, ViewerAttachmentResolver } from "../types";

// Managed images of the trusted viewer (ALY-220.3; D-22): the resolver and binder come from the data layer (the shell
// mounts the provider), because a pattern never imports it (BR-01). Without a provider the trusted viewer leaves
// `/api/storage/<uuid>` images as they are, which keeps strict surfaces and isolated renders unchanged (BR-04).

export interface ManagedImages {
  /** Signed-URL resolver for `/api/storage/<uuid>` attachment ids. */
  resolver: ViewerAttachmentResolver;
  /** Binds the `span[data-kb-attachment-image]` placeholders of a sanitized root. */
  bind: ViewerAttachmentBinder;
}

const ManagedImagesContext = createContext<ManagedImages | null>(null);

export const ManagedImagesProvider = ManagedImagesContext.Provider;

export function useManagedImages(): ManagedImages | null {
  return useContext(ManagedImagesContext);
}
