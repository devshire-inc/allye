// document pattern public API (ALY-70.1, AC-01, AC-03, BR-07). The editor chunk (./editor-module) is never
// re-exported here: DocumentBody loads it with a dynamic import() (contract C7, NFR-01); the viewer policy
// types are type-only (erased).
export { Document } from "./Document";
export { DocumentDock } from "./DocumentDock";
export { toggleDockActions } from "./dock-actions";
export { SideCard } from "./SideCard";
export type { DocumentProps } from "./Document";
export type { DocumentDockProps } from "./DocumentDock";
export type { ToggleDockActionsInput } from "./dock-actions";
export type { SideCardProps } from "./SideCard";
export type { DocumentBodyAttributes, DocumentViewerAnchors, DocumentViewerKb } from "./DocumentBody";
export type { DocumentCover, DocumentDockAction, DocumentIcon } from "./types";
export { useLeaveGuard } from "./use-leave-guard";
export type { LeaveGuard, LeaveGuardOptions } from "./use-leave-guard";
export { useAutosave } from "./autosave";
export type {
  AutosaveApi,
  AutosaveEvent,
  AutosaveOptions,
  AutosaveSnapshot,
  DraftMirrorEventLike,
  DraftMirrorLike,
  FailureKind,
  RemoteSnapshot,
  SaveFailure,
  SaveResult,
  SaveState,
  StoredDraftLike,
} from "./autosave";
export { SaveStatus } from "./SaveStatus";
export type { SaveStatusProps } from "./SaveStatus";
export { DraftBanner, SaveConflict, decideDraftOnOpen } from "./SaveConflict";
export type {
  DraftBannerProps,
  DraftBannerVariant,
  DraftDecision,
  RemoteVersion,
  SaveConflictProps,
  ServerText,
} from "./SaveConflict";
export { useVersionedDraft } from "./versioned-draft";
export type {
  VersionedDraftApi,
  VersionedDraftMirror,
  VersionedDraftOptions,
  VersionedDraftRestore,
  VersionedDraftState,
} from "./versioned-draft";
