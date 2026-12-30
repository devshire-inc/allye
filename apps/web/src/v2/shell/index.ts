// @v2/shell public surface (ALY-71). Slot components are imported by AppShell directly; the barrel
// carries what other modules need.
export { AppShell } from "./AppShell";
export { AuthFrame } from "./AuthFrame";
export type { AuthFrameProps } from "./AuthFrame";
export { TitleBar } from "./TitleBar";
export { connectStore, useConnectStore, connectEntryState } from "./connect-store";
export type { ConnectStore, ConnectState, ConnectEntryState } from "./connect-store";
