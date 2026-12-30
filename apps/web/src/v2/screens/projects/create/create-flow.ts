// Create-flow store (ALY-72.1): screens ask for a composer through `useCreateFlow()`; `<CreateHost>`
// (ALY-72.11) renders the request. A module store, so any screen can open a flow without prop drilling.
// The export names and argument shapes are a contract; ALY-72.11 replaces the host, not this API.
import { useSyncExternalStore } from "react";

export type CreateFlowRequest =
  | { kind: "project" }
  | { kind: "epic"; projectKey: string }
  | { kind: "spec"; projectKey: string; epicKey?: string }
  | { kind: "task"; projectKey: string; specKey: string; /** Spec anchors to prefill (coverage "Task for AC-nn"). */ refs?: string[] };

export interface CreateFlow {
  /** The open request, or null when no composer is open. */
  request: CreateFlowRequest | null;
  openProject: () => void;
  openEpic: (args: { projectKey: string }) => void;
  openSpec: (args: { projectKey: string; epicKey?: string }) => void;
  openTask: (args: { projectKey: string; specKey: string; refs?: string[] }) => void;
  close: () => void;
}

let current: CreateFlowRequest | null = null;
const listeners = new Set<() => void>();

function set(next: CreateFlowRequest | null): void {
  current = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getSnapshot = (): CreateFlowRequest | null => current;

const actions = {
  openProject: () => set({ kind: "project" }),
  openEpic: ({ projectKey }: { projectKey: string }) => set({ kind: "epic", projectKey }),
  openSpec: ({ projectKey, epicKey }: { projectKey: string; epicKey?: string }) => set({ kind: "spec", projectKey, epicKey }),
  openTask: ({ projectKey, specKey, refs }: { projectKey: string; specKey: string; refs?: string[] }) =>
    set({ kind: "task", projectKey, specKey, ...(refs?.length ? { refs } : {}) }),
  close: () => set(null),
};

/** Non-React read, for the host and tests. */
export function getCreateFlowRequest(): CreateFlowRequest | null {
  return current;
}

/** Non-React close, for the host and tests. */
export function closeCreateFlow(): void {
  set(null);
}

export function useCreateFlow(): CreateFlow {
  const request = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { request, ...actions };
}
