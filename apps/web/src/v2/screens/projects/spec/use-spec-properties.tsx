import { useMemo, useState, type ReactNode } from "react";

import { useSpecReviewersMutation, useUpdateSpec } from "@/hooks/use-specs";
import type { CoverageSummary } from "@/lib/projects/anchors";
import { PRIORITIES, PRIORITY_LABELS, SPEC_STATUS_CONFIG, SPEC_TYPES, SPEC_TYPE_CONFIG } from "@/lib/projects/constants";
import { parseTags } from "@/lib/schemas/projects.schema";
import type { Project, ProjectPriority, SpecDetail, SpecType, UpdateSpecDto } from "@/types/projects.types";
import type { PropertyEditorProps, PropertyItem } from "@v2/patterns";
import { Avatar, Button, Input, statusTone, toUserError, type UserError } from "@v2/ui";

import { OptionList, OwnerEditor, ReviewersEditor, type Option } from "./property-editors";

// Properties of the spec Document (SC-03, SC-04, SC-52): status and coverage read-only; type, priority,
// owner, apps and tags editable behind `spec.content.edit`; reviewers behind `spec.update` (links stay
// editable on done specs, v1 SpecHeader canEditLinks). Every save resolves on success and rejects with the
// mutation's error, which the pill shows inline (PropertyPanel contract); the hook also toasts, as in v1.

export interface UseSpecPropertiesArgs {
  spec: SpecDetail;
  project?: Pick<Project, "apps" | "team">;
  projectKey: string;
  coverage: CoverageSummary | null;
  /** `spec.content.edit`. */
  canEdit: boolean;
  /** `spec.update`. */
  canEditLinks: boolean;
}

export function useSpecProperties({ spec, project, projectKey, coverage, canEdit, canEditLinks }: UseSpecPropertiesArgs): {
  properties: PropertyItem[];
  error: UserError | undefined;
} {
  const update = useUpdateSpec();
  const reviewers = useSpecReviewersMutation();
  const [error, setError] = useState<UserError | undefined>(undefined);

  const run = async (operation: string, action: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      const mapped = toUserError(cause, { operation, projectKey, entityKey: spec.key });
      setError(mapped ?? undefined);
      throw cause;
    }
  };
  const patch = (dto: UpdateSpecDto) => run("spec.update", () => update.mutateAsync({ idOrKey: spec.key, dto, projectKey }));

  const properties = useMemo<PropertyItem[]>(() => {
    const items: PropertyItem[] = [];
    const linkedAppIds = spec.apps.map((a) => a.id);
    const addableApps = (project?.apps ?? []).filter((a) => !a.archived_at && !linkedAppIds.includes(a.id));

    items.push({
      id: "status",
      label: "Status",
      value: SPEC_STATUS_CONFIG[spec.status]?.label ?? spec.status,
      tone: statusTone.spec[spec.status],
      editable: false,
    });

    const typeLabel = SPEC_TYPE_CONFIG[spec.type]?.label ?? spec.type;
    items.push(
      canEdit
        ? {
            id: "type",
            label: "Type",
            value: typeLabel,
            editValue: spec.type,
            editable: true,
            renderEditor: (editor: PropertyEditorProps): ReactNode => (
              <OptionList
                label="Type"
                disabled={editor.saving}
                options={SPEC_TYPES.map((t) => ({ value: t, label: SPEC_TYPE_CONFIG[t].label, selected: t === spec.type }))}
                onPick={(value) => editor.save(value)}
              />
            ),
            onSave: (draft) => (draft === spec.type ? undefined : patch({ type: draft as SpecType })),
          }
        : { id: "type", label: "Type", value: typeLabel, editable: false },
    );

    const priorityLabel = PRIORITY_LABELS[spec.priority] ?? spec.priority;
    items.push(
      canEdit
        ? {
            id: "priority",
            label: "Priority",
            value: priorityLabel,
            editValue: spec.priority,
            editable: true,
            renderEditor: (editor: PropertyEditorProps): ReactNode => (
              <OptionList
                label="Priority"
                disabled={editor.saving}
                options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p], selected: p === spec.priority }))}
                onPick={(value) => editor.save(value)}
              />
            ),
            onSave: (draft) => (draft === spec.priority ? undefined : patch({ priority: draft as ProjectPriority })),
          }
        : { id: "priority", label: "Priority", value: priorityLabel, editable: false },
    );

    if (coverage && coverage.total > 0) {
      items.push({
        id: "coverage",
        label: "Coverage",
        value: `AC ${coverage.covered}/${coverage.total}`,
        tone: coverage.uncovered.length === 0 ? "green" : "warn",
        editable: false,
      });
    }

    const ownerName = spec.owner?.name ?? "No owner";
    const ownerIcon = spec.owner ? <Avatar size="sm" name={spec.owner.name} /> : undefined;
    items.push(
      canEdit
        ? {
            id: "owner",
            label: "Owner",
            value: ownerName,
            icon: ownerIcon,
            editable: true,
            renderEditor: (editor: PropertyEditorProps): ReactNode => <OwnerEditor editor={editor} ownerId={spec.owner?.id} />,
            onSave: (id) => (id === spec.owner?.id ? undefined : patch({ owner_id: id })),
          }
        : { id: "owner", label: "Owner", value: ownerName, icon: ownerIcon, editable: false },
    );

    const reviewerList = spec.reviewers ?? [];
    const reviewersValue = reviewerList.length > 0 ? reviewerList.map((r) => r.name).join(", ") : "No reviewers";
    items.push(
      canEditLinks
        ? {
            id: "reviewers",
            label: "Reviewers",
            value: reviewersValue,
            editable: true,
            renderEditor: (editor: PropertyEditorProps): ReactNode => (
              <ReviewersEditor editor={editor} teamId={project?.team?.id ?? ""} reviewerIds={reviewerList.map((r) => r.id)} />
            ),
            onSave: (userId) =>
              run("spec.reviewers", () =>
                reviewers.mutateAsync(
                  reviewerList.some((r) => r.id === userId)
                    ? { idOrKey: spec.key, remove: [userId] }
                    : { idOrKey: spec.key, add: [userId] },
                ),
              ),
          }
        : { id: "reviewers", label: "Reviewers", value: reviewersValue, editable: false },
    );

    const appsValue = spec.apps.length > 0 ? spec.apps.map((a) => (a.archived ? `${a.name} (archived)` : a.name)).join(", ") : "No apps";
    const appOptions: Option[] = [
      ...spec.apps.map((a) => ({ value: a.id, label: a.archived ? `${a.name} (archived)` : a.name, selected: true })),
      ...addableApps.map((a) => ({ value: a.id, label: a.name, selected: false })),
    ];
    items.push(
      canEdit && appOptions.length > 0
        ? {
            id: "apps",
            label: "Apps",
            value: appsValue,
            editable: true,
            renderEditor: (editor: PropertyEditorProps): ReactNode => (
              <OptionList label="Apps" disabled={editor.saving} options={appOptions} onPick={(value) => editor.save(value)} />
            ),
            // Archived links stay visible and removable; only non-archived apps can be added (D-32).
            onSave: (appId) =>
              patch({ app_ids: linkedAppIds.includes(appId) ? linkedAppIds.filter((id) => id !== appId) : [...linkedAppIds, appId] }),
          }
        : { id: "apps", label: "Apps", value: appsValue, editable: false },
    );

    const tagsValue = spec.tags.length > 0 ? spec.tags.map((t) => `#${t}`).join(" ") : "No tags";
    items.push(
      canEdit
        ? {
            id: "tags",
            label: "Tags",
            value: tagsValue,
            editValue: spec.tags.join(", "),
            editable: true,
            renderEditor: (editor: PropertyEditorProps): ReactNode => (
              <div className="flex w-ay-listbox flex-col gap-ay-8">
                <Input
                  aria-label="Tags"
                  placeholder="tag-a, tag-b"
                  value={editor.draft}
                  onChange={(e) => editor.setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") editor.save();
                  }}
                />
                <Button size="sm" loading={editor.saving} onClick={() => editor.save()}>
                  Save tags
                </Button>
              </div>
            ),
            onSave: (draft) => patch({ tags: parseTags(draft) }),
          }
        : { id: "tags", label: "Tags", value: tagsValue, editable: false },
    );
    return items;
    // `patch` / `run` close over mutation objects that are stable per render; spec and flags drive the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec, project, coverage, canEdit, canEditLinks, projectKey]);

  return { properties, error };
}
