// New / edit app sheet (PS-07, PS-08, PS-13): name, repository URL, default branch (prefilled with the most
// common branch) and a markdown description. Schema errors sit under their field; a rejected save shows
// its server message through an inline ErrorState (errors are left to the sheet by useSaveProjectApp).
import { useEffect, useState } from "react";

import { useSaveProjectApp } from "@/hooks/use-projects";
import { sameMarkdown } from "@/lib/markdown-normalize";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { projectAppSchema } from "@/lib/schemas/projects.schema";
import type { CreateProjectAppDto, ProjectApp, UpdateProjectAppDto } from "@/types/projects.types";
import { useDirtyWork } from "@v2/patterns/shared/dirty-work";
import {
  Button,
  ErrorState,
  Input,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  toUserError,
  useConfirm,
  type UserError,
} from "@v2/ui";

import { MarkdownField } from "../MarkdownField";

interface AppSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectKey: string;
  /** Existing app to edit; omit to create. */
  app?: ProjectApp | null;
  /** Prefilled default branch for new apps. */
  suggestedBranch?: string;
}

const LABEL = "text-ay-sm text-ay-m";

export function AppSheet({ open, onOpenChange, projectKey, app, suggestedBranch }: AppSheetProps) {
  const save = useSaveProjectApp(projectKey);
  const confirm = useConfirm();
  const [name, setName] = useState("");
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("");
  const [description, setDescription] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<UserError | null>(null);

  const initialBranch = app ? (app.default_branch ?? "") : (suggestedBranch ?? "");
  const dirty =
    name !== (app?.name ?? "") ||
    repositoryUrl !== (app?.repository_url ?? "") ||
    defaultBranch !== initialBranch ||
    !sameMarkdown(description, app?.description);
  // An open sheet with unsaved text holds the stale-chunk reload back; closed it keeps its old state (ALY-292.2, AC-04).
  useDirtyWork(open && dirty);

  useEffect(() => {
    if (!open) return;
    setName(app?.name ?? "");
    setRepositoryUrl(app?.repository_url ?? "");
    setDefaultBranch(app ? (app.default_branch ?? "") : (suggestedBranch ?? ""));
    setDescription(app?.description ?? "");
    setFieldErrors({});
    setFormError(null);
    // Reset only when the sheet (re)opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, app]);

  const requestClose = async () => {
    if (dirty && !save.isPending) {
      const discard = await confirm({
        title: "Discard changes?",
        description: PROJECTS_LABELS.unsavedChanges,
        confirmLabel: "Discard",
        tone: "danger",
      });
      if (!discard) return;
    }
    onOpenChange(false);
  };

  const submit = async () => {
    const parsed = projectAppSchema.safeParse({
      name,
      repository_url: repositoryUrl,
      default_branch: defaultBranch,
      description,
    });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      parsed.error.issues.forEach((issue) => {
        next[String(issue.path[0])] = issue.message;
      });
      setFieldErrors(next);
      setFormError(null);
      return;
    }
    const dto: CreateProjectAppDto | UpdateProjectAppDto = { name: parsed.data.name.trim() };
    if (parsed.data.repository_url || app?.repository_url) dto.repository_url = parsed.data.repository_url || undefined;
    if (parsed.data.default_branch || app?.default_branch) dto.default_branch = parsed.data.default_branch || undefined;
    if (description.trim() || app?.description) dto.description = description;
    try {
      await save.mutateAsync({ appId: app?.id, dto });
      onOpenChange(false);
    } catch (error) {
      const user = toUserError(error, { operation: "project.app.save", projectKey });
      if (!user) return;
      setFieldErrors(user.fields ?? {});
      setFormError({ ...user, fields: undefined });
    }
  };

  return (
    <Sheet open={open} onOpenChange={(next) => (next ? onOpenChange(true) : void requestClose())}>
      <SheetContent>
        <form
          className="flex min-h-ay-0 flex-1 flex-col gap-ay-16 p-ay-24"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <SheetHeader>
            <SheetTitle>{app ? `Edit ${app.name}` : "New app"}</SheetTitle>
            <SheetDescription>Apps are the codebases of the project (linked to specs and task files).</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-ay-6">
            <label htmlFor="app-name" className={LABEL}>
              Name
            </label>
            <Input
              id="app-name"
              value={name}
              maxLength={120}
              placeholder="e.g. web"
              invalid={!!fieldErrors.name}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
            {fieldErrors.name ? <p className="m-ay-0 text-ay-sm text-ay-red">{fieldErrors.name}</p> : null}
          </div>
          <div className="flex flex-col gap-ay-6">
            <label htmlFor="app-repo" className={LABEL}>
              Repository URL
            </label>
            <Input
              id="app-repo"
              value={repositoryUrl}
              placeholder="e.g. https://github.com/org/repo"
              invalid={!!fieldErrors.repository_url}
              onChange={(event) => setRepositoryUrl(event.target.value)}
            />
            {fieldErrors.repository_url ? <p className="m-ay-0 text-ay-sm text-ay-red">{fieldErrors.repository_url}</p> : null}
          </div>
          <div className="flex flex-col gap-ay-6">
            <label htmlFor="app-branch" className={LABEL}>
              Default branch
            </label>
            <Input
              id="app-branch"
              value={defaultBranch}
              placeholder="e.g. main"
              onChange={(event) => setDefaultBranch(event.target.value)}
            />
            {!app && suggestedBranch ? (
              <p className="m-ay-0 text-ay-xs text-ay-m">Prefilled with the branch the other apps of this project use.</p>
            ) : null}
          </div>
          <div className="flex min-h-ay-0 flex-1 flex-col gap-ay-6">
            <span className={LABEL}>Description</span>
            {open ? (
              <MarkdownField
                content={app?.description ?? ""}
                onSave={() => undefined}
                onChange={setDescription}
                changeDebounceMs={300}
                hideFooter
                label="App description"
                autoFocus={false}
                fill
                placeholder="What lives in this app (optional, Markdown)"
              />
            ) : null}
          </div>
          {formError ? <ErrorState error={formError} variant="inline" /> : null}
          <SheetFooter>
            <Button variant="secondary" onClick={() => void requestClose()}>
              Cancel
            </Button>
            <Button type="submit" loading={save.isPending}>
              {app ? "Save" : "Create app"}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
