import { Fragment, useId, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { useAppUrl } from "@/hooks/use-app-url";
import { useSpecTransition } from "@/hooks/use-specs";
import { SPEC_STATUS_CONFIG } from "@/lib/projects/constants";
import { PROJECTS_LABELS, SPEC_ACTION_LABELS } from "@/lib/projects/labels";
import { specPath } from "@/lib/projects/routes";
import { specReopenTarget, type ResolvedAction, type SpecUiAction } from "@/lib/projects/spec-actions";
import type { SpecDetail } from "@/types/projects.types";
import { PixelIcon, type PixelIconProps } from "@v2/assets";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  notifyError,
  IconButton,
  RowMenu,
  toast,
  type RowMenuEntry,
} from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";
import { serializeProjectSearch } from "../search-params";
import { CopySpecForAiButton } from "./CopySpecForAiButton";

// Lifecycle actions of the spec (SC-12..SC-15, SC-46..SC-50; AC-05, BR-03). The actions are exactly the
// resolved list of `resolveSpecActions` (through useCanProject, behind `spec.update`); this component only
// renders them. Approve, Cancel and Reopen ask for an optional comment or reason first; Cancel lives in the
// overflow menu, never next to Edit. Rejected transitions toast once from useSpecTransition (open-item
// links for SPEC_HAS_OPEN_ITEMS, the Edit content action for SPEC_EMPTY_CONTENT, the permission name for 403).

export interface SpecActionsBarProps {
  spec: SpecDetail;
  projectKey: string;
  /** The resolved actions (`useCanProject().specActions(spec)`). */
  actions: ResolvedAction<SpecUiAction>[];
  userId?: string | null;
  /** Below md: a bottom action bar with the primary action first and a More menu. */
  phone?: boolean;
  /**
   * `cover` (ALY-131, D-08): the desktop cover chips. Copy link is an icon chip; the lifecycle actions are chips
   * except while `editing` or `fold`ed, when they move into the "Spec options" menu. The Edit action is not
   * rendered (the cover keeps its own Edit chip behind the same gate).
   */
  variant?: "bar" | "cover";
  /** Cover only: the editor is open, so every lifecycle action lives in the options menu. */
  editing?: boolean;
  /** Cover only: below 1280px keep Copy link and the primary action as chips and fold the rest into the menu. */
  fold?: boolean;
  /** Asked by "Copy for AI" at the click: whether this person's unpublished text is left out. */
  hasUnpublishedDraft?: () => boolean;
  /** Cover only: extra options-menu entries after the lifecycle ones (Move to epic). */
  menuExtra?: readonly RowMenuEntry[];
}

type DialogKind = "approve" | "cancel" | "reopen" | null;

const ICON: Record<SpecUiAction, PixelIconProps["name"]> = {
  submit: "send",
  "back-to-draft": "undo",
  approve: "check",
  "remove-approval": "close",
  cancel: "ban",
  reopen: "refresh",
  edit: "edit",
  "copy-link": "link",
};

/** The "Edit" action opens the editor through `?edit=1`; its accessible name stays distinct from the editor's own Edit button. */
const EDIT_NAME = "Edit content";

function label(id: SpecUiAction): string {
  return id === "edit" ? "Edit" : SPEC_ACTION_LABELS[id];
}

export function SpecActionsBar({
  spec,
  projectKey,
  actions,
  userId,
  phone = false,
  variant = "bar",
  editing = false,
  fold = false,
  menuExtra = [],
  hasUnpublishedDraft,
}: SpecActionsBarProps) {
  const transition = useSpecTransition();
  const appUrl = useAppUrl();
  const [, setSearchParams] = useSearchParams();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [text, setText] = useState("");
  const textId = useId();

  const overflow = actions.filter((action) => action.id === "cancel");
  const visible = actions.filter((action) => action.id !== "cancel");
  const isOwner = !!userId && spec.owner?.id === userId;
  const reopenTo = specReopenTarget(spec.status);

  const run = (action: Exclude<SpecUiAction, "edit" | "copy-link">, body: object = {}) =>
    transition.mutate({ idOrKey: spec.key, action, from: spec.status, body, projectKey });

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(appUrl(specPath(projectKey, spec.key)));
      toast.success("Link copied");
    } catch (error) {
      notifyError(error, { operation: "spec.copy-link", entityKey: spec.key, projectKey });
    }
  };

  const trigger = (id: SpecUiAction) => {
    setText("");
    switch (id) {
      case "edit":
        return setSearchParams((prev) => serializeProjectSearch({ edit: true }, prev));
      case "copy-link":
        return void copyLink();
      case "approve":
      case "cancel":
      case "reopen":
        return setDialog(id);
      default:
        return run(id);
    }
  };

  const confirm = () => {
    const value = text.trim();
    if (dialog === "approve") run("approve", { version: spec.current_version, ...(value ? { comment: value } : {}) });
    if (dialog === "cancel") run("cancel", value ? { reason: value } : {});
    if (dialog === "reopen") run("reopen", value ? { reason: value } : {});
    setDialog(null);
  };

  const dialogTitle =
    dialog === "approve"
      ? `Approve ${spec.key} v${spec.current_version}?`
      : dialog === "cancel"
        ? `Cancel ${spec.key}?`
        : `Reopen ${spec.key}?`;
  const dialogText =
    dialog === "approve"
      ? isOwner
        ? PROJECTS_LABELS.selfApprovalNotice
        : "Your approval applies to the current version."
      : dialog === "cancel"
        ? "The spec becomes read-only. Nothing is deleted; you can reopen it later (it goes back to Draft)."
        : reopenTo
          ? `The spec moves to ${SPEC_STATUS_CONFIG[reopenTo].label}${reopenTo === "draft" ? " and needs a new review" : ""}.`
          : "";

  const dialogs = (
    <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>{dialogText}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-ay-6">
          <label htmlFor={textId} className="text-ay-sm text-ay-m">
            {dialog === "approve" ? "Comment (optional)" : "Reason (optional)"}
          </label>
          <textarea
            id={textId}
            rows={3}
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="w-full rounded-ay-12 border border-ay-b2 bg-ay-bg px-ay-14 py-ay-10 text-ay-base text-ay-t"
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setDialog(null)}>
            Close
          </Button>
          <Button variant={dialog === "cancel" ? "danger" : "primary"} onClick={confirm}>
            {dialog === "approve" ? "Approve" : dialog === "cancel" ? "Cancel spec" : "Reopen"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  const overflowMenu =
    overflow.length > 0 ? (
      <RowMenu
        label={PROJECTS_LABELS.moreActions}
        align="end"
        side={phone ? "top" : "bottom"}
        triggerVariant="outline"
        items={overflow.map((action) => ({
          id: action.id,
          label: SPEC_ACTION_LABELS[action.id],
          danger: true,
          disabled: transition.isPending,
          icon: <PixelIcon name={ICON[action.id]} size={ICON_SM} />,
          onSelect: () => trigger(action.id),
        }))}
      />
    ) : null;

  const copyForAi = <CopySpecForAiButton spec={spec} projectKey={projectKey} hasUnpublishedDraft={hasUnpublishedDraft} />;

  if (variant === "cover") {
    const copy = actions.find((action) => action.id === "copy-link");
    const lifecycle = actions.filter((action) => !["edit", "copy-link", "cancel"].includes(action.id));
    const isPrimary = (id: SpecUiAction) => id === "approve" || id === "submit";
    const chips = editing ? [] : fold ? lifecycle.filter((action) => isPrimary(action.id)).slice(0, 1) : lifecycle;
    const folded = lifecycle.filter((action) => !chips.includes(action));
    const entries: RowMenuEntry[] = [
      ...folded.map((action) => ({
        id: action.id,
        label: SPEC_ACTION_LABELS[action.id],
        disabled: !!action.disabled || transition.isPending,
        disabledReason: action.disabled ? (action.reason ?? "Not available right now") : undefined,
        icon: <PixelIcon name={ICON[action.id]} size={ICON_SM} />,
        onSelect: () => trigger(action.id),
      })),
      ...overflow.map((action) => ({
        id: action.id,
        label: SPEC_ACTION_LABELS[action.id],
        danger: true,
        disabled: transition.isPending,
        icon: <PixelIcon name={ICON[action.id]} size={ICON_SM} />,
        onSelect: () => trigger(action.id),
      })),
    ];
    const menu: RowMenuEntry[] =
      menuExtra.length > 0 && entries.length > 0 ? [...entries, { type: "separator" }, ...menuExtra] : [...entries, ...menuExtra];
    return (
      <div role="toolbar" aria-label="Spec actions" className="flex min-w-ay-0 flex-wrap items-center gap-ay-8">
        {copy ? (
          <IconButton
            size="sm"
            variant="secondary"
            label={SPEC_ACTION_LABELS["copy-link"]}
            icon={<PixelIcon name={ICON["copy-link"]} size={ICON_SM} />}
            onClick={() => trigger("copy-link")}
          />
        ) : null}
        {copyForAi}
        {chips.map((action) => (
          <Button
            key={action.id}
            size="sm"
            variant={isPrimary(action.id) && !action.disabled ? "primary" : "secondary"}
            title={action.disabled ? undefined : action.reason}
            disabled={!!action.disabled || transition.isPending}
            disabledReason={action.disabled ? (action.reason ?? "Not available right now") : undefined}
            leadingIcon={<PixelIcon name={ICON[action.id]} size={ICON_SM} />}
            onClick={() => trigger(action.id)}
          >
            {label(action.id)}
          </Button>
        ))}
        {menu.length > 0 ? <RowMenu label="Spec options" align="end" triggerVariant="outline" items={menu} /> : null}
        {dialogs}
      </div>
    );
  }

  const barClass = phone
    ? "sticky bottom-ay-0 z-10 flex min-w-ay-0 flex-wrap items-center gap-ay-8 border-t border-ay-b bg-ay-bg p-ay-12"
    : "flex min-w-ay-0 flex-wrap items-center gap-ay-8";

  return (
    <div role="toolbar" aria-label="Spec actions" className={barClass}>
      {visible.map((action, index) => {
        const primary = phone ? index === 0 && !action.disabled && action.id !== "copy-link" && action.id !== "edit" : action.id === "approve" || action.id === "submit";
        const name = action.id === "edit" ? EDIT_NAME : label(action.id);
        return (
          <Fragment key={action.id}>
            <Button
              size="sm"
              variant={primary ? "primary" : "secondary"}
              className="shrink-0"
              aria-label={action.id === "edit" ? name : undefined}
              title={action.disabled ? undefined : action.reason}
              disabled={!!action.disabled || (transition.isPending && action.id !== "copy-link" && action.id !== "edit")}
              disabledReason={action.disabled ? (action.reason ?? "Not available right now") : undefined}
              leadingIcon={<PixelIcon name={ICON[action.id]} size={ICON_SM} />}
              onClick={() => trigger(action.id)}
            >
              {label(action.id)}
            </Button>
            {action.id === "copy-link" ? copyForAi : null}
          </Fragment>
        );
      })}
      {overflowMenu}
      {dialogs}
    </div>
  );
}
