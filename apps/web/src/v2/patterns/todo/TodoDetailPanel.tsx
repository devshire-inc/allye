import { cva } from "class-variance-authority";
import {
  forwardRef,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import { Button, ErrorState, Input, Pill, Select, Skeleton, Textarea, type PillTone, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { LazyMarkdownViewer } from "../editor";
import { PropertyPill, type PropertyItem } from "../property-panel";
import { fieldMessage, sanitizedError, withoutFields } from "../shared/error-fields";
import { ChecklistTicks } from "./ChecklistTicks";
import type { TodoPriorityLevel } from "./PriorityMark";

// TodoDetailPanel (ALY-149.9, AC-09, AC-19, BR-06, BR-07, D-05, D-06). Controlled and presentational: props in,
// intents out (return the mutation's promise; it must settle). One content for the desktop right panel and the
// mobile bottom Sheet: the host (ALY-149.10) picks the container and passes `layout`.
// Prototype Todos detail: status pill + menu, inline title, date / priority pills, spec pill, category, tags,
// notes, checklist, activity. Dropped (no data/API): "created via MCP", `[[note]]` links, `@spec` mentions.
// User content is React text everywhere; notes go through the strict viewer (`kb={{}}`: no raw HTML, no remote
// images, inert links, so a `javascript:` URL is never an anchor).

export type TodoDetailStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoDetailSpec {
  state: "ok";
  key: string;
  title: string;
  status: string;
}
export interface TodoDetailSpecUnavailable {
  state: "unavailable";
}

/** The todo as the panel needs it (the screen maps its API item to this shape). */
export interface TodoDetailData {
  id: string;
  title: string;
  /** Notes (markdown source). */
  content: string;
  status: TodoDetailStatus;
  priority: TodoPriorityLevel;
  /** Stored category; an unknown value is shown verbatim. null/empty = none. */
  category: string | null;
  tags: readonly string[];
  /** YYYY-MM-DD or null. */
  scheduledFor: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set when the todo is completed or cancelled. */
  closedAt: string | null;
  spec: TodoDetailSpec | TodoDetailSpecUnavailable | null;
  checklistDone: number;
  checklistTotal: number;
}

export type TodoDetailField = "title" | "status" | "schedule" | "priority" | "category" | "tags" | "notes" | "spec" | "checklist";

export interface TodoCategoryOption {
  value: string;
  label: string;
}

const TODO_DETAIL_MAX_TITLE = 200;
const TODO_DETAIL_MAX_TAGS = 20;
const TODO_DETAIL_MAX_TAG_LENGTH = 50;
const TODO_DETAIL_MAX_NOTES = 10000;

const STATUS_OPTIONS: readonly { value: TodoDetailStatus; label: string; tone: PillTone }[] = [
  { value: "pending", label: "Backlog", tone: "neutral" },
  { value: "in_progress", label: "In progress", tone: "blue" },
  { value: "completed", label: "Completed", tone: "green" },
  { value: "cancelled", label: "Cancelled", tone: "red" },
];
const PRIORITY_OPTIONS: readonly { value: TodoPriorityLevel; label: string; tone: PillTone }[] = [
  { value: "urgent", label: "Urgent", tone: "red" },
  { value: "high", label: "High", tone: "warn" },
  { value: "medium", label: "Medium", tone: "blue" },
  { value: "low", label: "Low", tone: "neutral" },
];
const DEFAULT_CATEGORIES: readonly TodoCategoryOption[] = [
  { value: "work", label: "Work" },
  { value: "personal", label: "Personal" },
  { value: "study", label: "Study" },
  { value: "health", label: "Health" },
  { value: "finance", label: "Finance" },
  { value: "shopping", label: "Shopping" },
  { value: "travel", label: "Travel" },
  { value: "other", label: "Other" },
];

const STRICT = {} as const;
const MS_PER_DAY = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const root = cva("flex min-w-0 flex-col gap-ay-16 text-ay-t", {
  variants: { layout: { panel: "p-ay-20", sheet: "p-ay-16" } },
  defaultVariants: { layout: "panel" },
});
const FIELD = "flex min-w-0 flex-col gap-ay-6";
const FIELD_LABEL = "font-mono text-ay-2xs uppercase text-ay-m";
const FIELD_ERROR = "m-ay-0 text-ay-sm text-ay-red";
const OPTION = cn(
  "flex min-h-ay-32 coarse:min-h-ay-52 w-full items-center gap-ay-8 rounded-ay-8 px-ay-10 text-left text-ay-md text-ay-t hover:bg-ay-p aria-pressed:bg-ay-r",
  FOCUS_RING,
);
const dateTrigger = cva("inline-flex rounded-ay-pill", { variants: { overdue: { true: "text-ay-red", false: "" } }, defaultVariants: { overdue: false } });

function isIso(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** "Today", "Tomorrow", "Oct 16" (year appended when it differs from today's). Pure. */
function todoDetailDateLabel(iso: string, today: string): string {
  if (!isIso(iso)) return iso;
  if (isIso(today)) {
    const days = Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / MS_PER_DAY);
    if (days === 0) return "Today";
    if (days === 1) return "Tomorrow";
  }
  const [y, m, d] = iso.split("-").map(Number);
  const base = `${MONTHS[m - 1] ?? iso} ${d}`;
  return isIso(today) && today.slice(0, 4) !== iso.slice(0, 4) ? `${base}, ${y}` : base;
}

/** Default timestamp formatter: "Oct 16, 2026, 2:05 PM" in the browser locale rules for en-US; "" when invalid. */
function formatDetailTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

/** Runs an intent; a rejected promise is swallowed here (the caller reports it) and runs `onFail`. */
function run(result: void | Promise<unknown>, onFail?: () => void): void {
  void Promise.resolve(result).catch(() => onFail?.());
}

export interface TodoDetailPanelProps {
  todo: TodoDetailData;
  /** Local calendar date, YYYY-MM-DD (the panel never reads the clock). */
  today: string;
  /** Container hint: right panel on desktop, bottom sheet on phones. */
  layout?: "panel" | "sheet";
  /** Title commit (blur or Enter, trimmed, never empty, only when changed). Escape cancels. */
  onTitleChange: (title: string) => void | Promise<unknown>;
  onStatusChange: (status: TodoDetailStatus) => void | Promise<unknown>;
  onPriorityChange: (priority: TodoPriorityLevel) => void | Promise<unknown>;
  /** Category select; null clears. */
  onCategoryChange: (category: string | null) => void | Promise<unknown>;
  /** The complete next tag list (added lower-cased and trimmed, no duplicates, max 20 of 50 chars). */
  onTagsChange: (tags: string[]) => void | Promise<unknown>;
  /** Notes commit (blur of the textarea, only when changed). Escape cancels. */
  onNotesChange: (content: string) => void | Promise<unknown>;
  /** "Unlink" of an unavailable spec. */
  onUnlinkSpec?: () => void | Promise<unknown>;
  /**
   * Date pill slot: receives the trigger button (a labelled pill) and returns it wrapped by the host's
   * schedule menu (`<ScheduleMenu …>{trigger}</ScheduleMenu>`). Without it the date is read-only.
   */
  renderSchedule?: (trigger: ReactElement) => ReactNode;
  /** Link target of an ok spec; the pill is a link only when the spec is ok and this is given. */
  hrefForSpec?: (spec: TodoDetailSpec) => string;
  /** Replaces the whole spec field (the spec link editor, ALY-149.11). */
  specField?: ReactNode;
  /** Replaces the read-only checklist summary (the checklist editor, ALY-149.11). */
  checklist?: ReactNode;
  /** Header actions (the host's row menu: Duplicate, Copy link, Copy title, Delete, …). */
  actions?: ReactNode;
  categoryOptions?: readonly TodoCategoryOption[];
  /** Activity time formatter (default: en-US medium date, short time). */
  formatTime?: (iso: string) => string;
  /** Per-field save in flight (aria-busy). */
  pending?: Partial<Record<TodoDetailField, boolean>>;
  /** Last failure, already converted with `toUserError`; `fields` keys are the TodoDetailField names. */
  error?: UserError;
  className?: string;
}

function StatusAndPriority({
  todo,
  error,
  onStatusChange,
  onPriorityChange,
}: Pick<TodoDetailPanelProps, "todo" | "error" | "onStatusChange" | "onPriorityChange">) {
  const status = STATUS_OPTIONS.find((o) => o.value === todo.status);
  const priority = PRIORITY_OPTIONS.find((o) => o.value === todo.priority);
  const statusItem: PropertyItem = {
    id: "status",
    label: "Status",
    value: status?.label ?? todo.status,
    tone: status?.tone,
    editable: true,
    onSave: (draft) => {
      const next = STATUS_OPTIONS.find((o) => o.value === draft);
      return next ? onStatusChange(next.value) : undefined;
    },
    renderEditor: ({ save }) => (
      <div role="group" aria-label="Status" className="flex flex-col gap-ay-2">
        {STATUS_OPTIONS.map((option) => (
          <button key={option.value} type="button" aria-pressed={option.value === todo.status} className={OPTION} onClick={() => save(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
    ),
  };
  const priorityItem: PropertyItem = {
    id: "priority",
    label: "Priority",
    value: priority?.label ?? todo.priority,
    tone: priority?.tone,
    editable: true,
    onSave: (draft) => {
      const next = PRIORITY_OPTIONS.find((o) => o.value === draft);
      return next ? onPriorityChange(next.value) : undefined;
    },
    renderEditor: ({ save }) => (
      <div role="group" aria-label="Priority" className="flex flex-col gap-ay-2">
        {PRIORITY_OPTIONS.map((option) => (
          <button key={option.value} type="button" aria-pressed={option.value === todo.priority} className={OPTION} onClick={() => save(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
    ),
  };
  return (
    <>
      <PropertyPill key={`status-${todo.id}`} property={statusItem} error={error} />
      <PropertyPill key={`priority-${todo.id}`} property={priorityItem} error={error} display="labelled" />
    </>
  );
}

function TitleField({
  todo,
  busy,
  message,
  onTitleChange,
}: {
  todo: TodoDetailData;
  busy: boolean;
  message?: string;
  onTitleChange: TodoDetailPanelProps["onTitleChange"];
}) {
  const [draft, setDraft] = useState(todo.title);
  const [empty, setEmpty] = useState(false);
  const cancelled = useRef(false);
  const messageId = useId();
  useEffect(() => {
    setDraft(todo.title);
    setEmpty(false);
  }, [todo.id, todo.title]);

  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    const next = draft.trim();
    if (!next) {
      setEmpty(true);
      setDraft(todo.title);
      return;
    }
    setEmpty(false);
    setDraft(next);
    if (next !== todo.title) run(onTitleChange(next), () => setDraft(todo.title));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") event.currentTarget.blur();
    else if (event.key === "Escape") {
      cancelled.current = true;
      setDraft(todo.title);
      setEmpty(false);
      event.currentTarget.blur();
    }
  };
  const shown = empty ? "Title is required" : message;
  return (
    <div className={FIELD} aria-busy={busy || undefined}>
      <Input
        aria-label="Title"
        aria-describedby={shown ? messageId : undefined}
        invalid={!!shown}
        maxLength={TODO_DETAIL_MAX_TITLE}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
      {shown ? (
        <p id={messageId} className={FIELD_ERROR}>
          {shown}
        </p>
      ) : null}
    </div>
  );
}

function TagsField({
  tags,
  busy,
  message,
  onTagsChange,
}: {
  tags: readonly string[];
  busy: boolean;
  message?: string;
  onTagsChange: TodoDetailPanelProps["onTagsChange"];
}) {
  const [draft, setDraft] = useState("");
  const labelId = useId();
  const full = tags.length >= TODO_DETAIL_MAX_TAGS;
  const add = () => {
    const next = draft.trim().replace(/^#/, "").trim().toLowerCase();
    setDraft("");
    if (!next || full || tags.some((t) => t.toLowerCase() === next)) return;
    run(onTagsChange([...tags, next]));
  };
  return (
    <div className={FIELD} aria-busy={busy || undefined}>
      <span className={FIELD_LABEL} id={labelId}>
        Tags
      </span>
      {tags.length > 0 ? (
        <ul aria-labelledby={labelId} className="m-ay-0 flex list-none flex-wrap gap-ay-6 p-ay-0">
          {tags.map((tag) => (
            <li key={tag}>
              <Pill size="sm" onRemove={() => run(onTagsChange(tags.filter((t) => t !== tag)))}>
                {tag}
              </Pill>
            </li>
          ))}
        </ul>
      ) : null}
      <Input
        size="sm"
        aria-label="Add tag"
        placeholder={full ? "Tag limit reached" : "Add tag, press Enter"}
        disabled={full}
        maxLength={TODO_DETAIL_MAX_TAG_LENGTH}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            add();
          }
        }}
      />
      {message ? <p className={FIELD_ERROR}>{message}</p> : null}
    </div>
  );
}

function NotesField({
  content,
  busy,
  message,
  onNotesChange,
}: {
  content: string;
  busy: boolean;
  message?: string;
  onNotesChange: TodoDetailPanelProps["onNotesChange"];
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content);
  const cancelled = useRef(false);
  const labelId = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editing) area.current?.focus();
  }, [editing]);

  const finish = () => {
    const escaped = cancelled.current;
    if (escaped) {
      cancelled.current = false;
      setDraft(content);
    } else if (draft !== content) {
      // A rejected save keeps the typed text and reopens the editor (the host shows the error).
      run(onNotesChange(draft), () => {
        setEditing(true);
      });
    }
    setEditing(false);
    // Give focus back only after Escape, or when nothing else took it (never steal it from another control).
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (escaped || !active || active === document.body) edit.current?.focus();
    });
  };
  return (
    <div className={FIELD} aria-busy={busy || undefined}>
      <div className="flex items-center justify-between gap-ay-8">
        <span className={FIELD_LABEL} id={labelId}>
          Notes
        </span>
        {!editing ? (
          <Button ref={edit} variant="ghost" size="sm" onClick={() => {
              setDraft(content);
              setEditing(true);
            }}>
            {content ? "Edit notes" : "Add notes"}
          </Button>
        ) : null}
      </div>
      {editing ? (
        <Textarea
          ref={area}
          aria-labelledby={labelId}
          maxLength={TODO_DETAIL_MAX_NOTES}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={finish}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              cancelled.current = true;
              e.currentTarget.blur();
            }
          }}
        />
      ) : content.trim() ? (
        <div aria-labelledby={labelId} role="group" className="min-w-0 text-ay-base">
          <Suspense fallback={<Skeleton shape="block" />}>
            <LazyMarkdownViewer content={content} kb={STRICT} />
          </Suspense>
        </div>
      ) : (
        <p className="m-ay-0 text-ay-md italic text-ay-m">No notes yet</p>
      )}
      {message ? <p className={FIELD_ERROR}>{message}</p> : null}
    </div>
  );
}

export const TodoDetailPanel = forwardRef<HTMLElement, TodoDetailPanelProps>(function TodoDetailPanel(
  {
    todo,
    today,
    layout = "panel",
    onTitleChange,
    onStatusChange,
    onPriorityChange,
    onCategoryChange,
    onTagsChange,
    onNotesChange,
    onUnlinkSpec,
    renderSchedule,
    hrefForSpec,
    specField,
    checklist,
    actions,
    categoryOptions = DEFAULT_CATEGORIES,
    formatTime = formatDetailTime,
    pending = {},
    error,
    className,
  },
  ref,
) {
  const safe = useMemo(() => sanitizedError(error), [error]);
  const categoryId = useId();
  const shownFields: TodoDetailField[] = ["title", "category", "tags", "notes", "spec", "schedule", "checklist"];
  const rest = safe ? withoutFields(safe, shownFields) : undefined;
  const closed = todo.status === "completed" || todo.status === "cancelled";
  const overdue = !closed && !!todo.scheduledFor && isIso(today) && todo.scheduledFor < today;
  const dateText = todo.scheduledFor ? todoDetailDateLabel(todo.scheduledFor, today) : "No date";
  const category = todo.category ?? "";
  const options = useMemo(() => {
    const known = categoryOptions.some((o) => o.value === category);
    return [
      { value: "", label: "None" },
      ...(category && !known ? [{ value: category, label: category }] : []),
      ...categoryOptions,
    ];
  }, [categoryOptions, category]);

  const trigger = (
    <button type="button" aria-label={`Schedule: ${dateText}`} className={cn(dateTrigger({ overdue }), FOCUS_RING)}>
      <Pill trailing="chevron" tone={overdue ? "red" : undefined}>
        {dateText}
      </Pill>
    </button>
  );
  const spec = todo.spec;
  const activity: { label: string; at: string }[] = [
    { label: "Created", at: todo.createdAt },
    ...(todo.updatedAt && todo.updatedAt !== todo.createdAt ? [{ label: "Updated", at: todo.updatedAt }] : []),
    ...(closed && todo.closedAt ? [{ label: todo.status === "completed" ? "Completed" : "Cancelled", at: todo.closedAt }] : []),
  ];

  return (
    <section
      ref={ref}
      aria-label="Todo details"
      data-closed={closed || undefined}
      className={cn(root({ layout }), className)}
    >
      <div className="flex items-center justify-between gap-ay-8">
        <div className="flex flex-wrap items-center gap-ay-8">
          <StatusAndPriority todo={todo} error={safe} onStatusChange={onStatusChange} onPriorityChange={onPriorityChange} />
          <span aria-busy={pending.schedule || undefined} className="inline-flex">
            {renderSchedule ? (
              renderSchedule(trigger)
            ) : (
              <Pill tone={overdue ? "red" : undefined} icon={<span className="sr-only">Date:</span>}>
                {dateText}
              </Pill>
            )}
          </span>
        </div>
        {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
      </div>

      {fieldMessage(safe, "schedule") ? <p className={FIELD_ERROR}>{fieldMessage(safe, "schedule")}</p> : null}

      <TitleField key={`title-${todo.id}`} todo={todo} busy={!!pending.title} message={fieldMessage(safe, "title")} onTitleChange={onTitleChange} />

      <div className={FIELD} aria-busy={pending.spec || undefined}>
        <span className={FIELD_LABEL}>Spec</span>
        {specField ??
          (spec?.state === "ok" ? (
            hrefForSpec ? (
              <a
                href={hrefForSpec(spec)}
                className={cn("inline-flex w-fit max-w-full items-center gap-ay-8 rounded-ay-8 text-ay-md text-ay-a", FOCUS_RING)}
              >
                <span className="font-mono">{spec.key}</span>
                <span className="truncate">{spec.title}</span>
                <span className="text-ay-m">{spec.status}</span>
              </a>
            ) : (
              <span className="inline-flex items-center gap-ay-8 text-ay-md">
                <span className="font-mono">{spec.key}</span>
                <span className="truncate">{spec.title}</span>
                <span className="text-ay-m">{spec.status}</span>
              </span>
            )
          ) : spec?.state === "unavailable" ? (
            <span className="inline-flex items-center gap-ay-8 text-ay-md text-ay-m">
              <span>Spec unavailable</span>
              {onUnlinkSpec ? (
                <Button variant="ghost" size="sm" onClick={() => run(onUnlinkSpec())}>
                  Unlink
                </Button>
              ) : null}
            </span>
          ) : (
            <span className="text-ay-md text-ay-m">No spec linked</span>
          ))}
        {fieldMessage(safe, "spec") ? <p role="alert" className={FIELD_ERROR}>{fieldMessage(safe, "spec")}</p> : null}
      </div>

      <div className={FIELD} aria-busy={pending.category || undefined}>
        <label htmlFor={categoryId} className={FIELD_LABEL}>
          Category
        </label>
        <Select
          id={categoryId}
          size="sm"
          value={category}
          options={options}
          invalid={!!fieldMessage(safe, "category")}
          onValueChange={(value) => run(onCategoryChange(value === "" ? null : value))}
        />
        {fieldMessage(safe, "category") ? <p className={FIELD_ERROR}>{fieldMessage(safe, "category")}</p> : null}
      </div>

      <TagsField key={`tags-${todo.id}`} tags={todo.tags} busy={!!pending.tags} message={fieldMessage(safe, "tags")} onTagsChange={onTagsChange} />

      <NotesField key={`notes-${todo.id}`} content={todo.content} busy={!!pending.notes} message={fieldMessage(safe, "notes")} onNotesChange={onNotesChange} />

      <div className={FIELD} aria-busy={pending.checklist || undefined}>
        <span className={FIELD_LABEL}>Checklist</span>
        {checklist ??
          (todo.checklistTotal > 0 ? (
            <ChecklistTicks done={todo.checklistDone} total={todo.checklistTotal} />
          ) : (
            <span className="text-ay-md text-ay-m">No checklist</span>
          ))}
        {fieldMessage(safe, "checklist") ? <p role="alert" className={FIELD_ERROR}>{fieldMessage(safe, "checklist")}</p> : null}
      </div>

      <div className={FIELD}>
        <h3 className={cn(FIELD_LABEL, "m-ay-0 font-normal")}>Activity</h3>
        <ul className="m-ay-0 flex list-none flex-col gap-ay-4 p-ay-0 font-mono text-ay-2xs text-ay-m">
          {activity.map((entry) => (
            <li key={entry.label}>{`${entry.label} ${formatTime(entry.at)}`.trim()}</li>
          ))}
        </ul>
      </div>

      {rest ? <ErrorState variant="inline" error={rest} /> : null}
    </section>
  );
});
