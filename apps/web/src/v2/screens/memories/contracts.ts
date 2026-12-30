import { createContext, useContext } from "react";

// Contracts between the full-graph screen (`/memories/graph`) and its bodies (ALY-75.2, trimmed by ALY-127.9).
// The graph screen owns the delete confirmation and the navigation to the reader; the graph and its List view
// are props in, intents out. The reader at `/memories` does not use this context.

export interface MemoryRef {
  id: string;
  title: string;
}

/** Intents the graph and its List view can raise. */
export interface MemoriesV2ContextValue {
  /** Open a memory in the reader: `/memories?memory=<id>`. */
  openMemory: (id: string) => void;
  /** Open the reader's create form: `/memories?new=1`. */
  openCreate: () => void;
  /** Ask to delete (useConfirm "Delete Memory?"), then delete and toast. */
  requestDelete: (memory: MemoryRef) => void;
}

export const MemoriesV2Context = createContext<MemoriesV2ContextValue | null>(null);

export function useMemoriesV2(): MemoriesV2ContextValue {
  const value = useContext(MemoriesV2Context);
  if (!value) throw new Error("useMemoriesV2 must be used inside the Memories graph screen.");
  return value;
}

/** Props of the graph body the screen renders for `/memories/graph`. */
export interface MemoryGraphProps {
  /** The `?root=` focus, if any. */
  rootId: string | undefined;
  /** The selected node, or null. */
  openId: string | null;
  mobile: boolean;
}
