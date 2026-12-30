import { useState } from "react";

import { Composer, type ComposerValues } from "@v2/patterns";
import { toUserError, toast, type UserError } from "@v2/ui";

import { useLocalToday } from "../data/use-local-today";
import { useCreateTodo, type CreateTodoInput, type TodoPriority, type TodoStatus } from "../data/use-todo-mutations";
import { isIsoDate } from "../model/classify";
import {
  CATEGORY_LABEL,
  PRIORITY_LABEL,
  TODO_CATEGORIES,
  TODO_PRIORITIES,
  TODO_STATUSES,
  isPriority,
  type TodoStatusValue,
} from "../model/constants";
import type { QuickAddDraft } from "../todos-types";
import { QUICK_ADD_MAX_TAG_LENGTH, QUICK_ADD_MAX_TITLE, parseQuickAdd } from "./parse";

// New todo composer (ALY-149.8, AC-03, BR-02, T10): the v2 Composer pattern with title, priority, status, date,
// category, tags, spec key and description, prefilled from the quick-add hero (parseQuickAdd). The Composer owns
// the dialog semantics, the dirty-discard confirmation and the double-submit guard; this file validates lightly,
// creates through useCreateTodo and maps API failures to the field they belong to (`error.fields`).
// The date is a text field in the Composer's input slot (it has no date type): YYYY-MM-DD, checked as a real
// calendar day; a past day is rejected by the API and its message shows under the field.

const COMPOSER_MAX_TAGS = 20;
const COMPOSER_MAX_TAG_LENGTH = QUICK_ADD_MAX_TAG_LENGTH;
const MAX_CONTENT = 10000;
const SPEC_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;
const NO_CATEGORY = "none";
const DEFAULT_PRIORITY: TodoPriority = "medium";
const DEFAULT_STATUS: TodoStatusValue = "pending";

const STATUS_LABEL: Record<TodoStatusValue, string> = {
  pending: "Backlog",
  in_progress: "In progress",
  completed: "Done",
  cancelled: "Cancelled",
};

const PRIORITY_OPTIONS = TODO_PRIORITIES.map((value) => ({ value, label: PRIORITY_LABEL[value] }));
const STATUS_OPTIONS = TODO_STATUSES.map((value) => ({ value, label: STATUS_LABEL[value] }));
const CATEGORY_OPTIONS = [
  { value: NO_CATEGORY, label: "None" },
  ...TODO_CATEGORIES.map((value) => ({ value, label: CATEGORY_LABEL[value] })),
];

const FAILED_VALIDATION: Omit<UserError, "fields"> = { title: "Check the highlighted fields", isUnexpected: false };
const GENERIC_FAILURE: UserError = { title: "Could not create the todo", isUnexpected: true };

function isStatus(value: string): value is TodoStatusValue {
  return (TODO_STATUSES as readonly string[]).includes(value);
}

/** Field of the composer an API failure belongs to (by code first, then by what the message talks about). */
function fieldOfFailure(user: UserError): string | null {
  switch (user.code) {
    case "TODO_DATE_IN_PAST":
    case "TODO_DATE_CONFLICT":
      return "scheduledFor";
    case "SPEC_NOT_FOUND_OR_UNREADABLE":
      return "specKey";
    case "TODO_LIMIT_REACHED":
      return null;
    default:
      break;
  }
  const text = `${user.title} ${user.message ?? ""}`;
  if (user.code === "VALIDATION_FAILED" || user.status === 400 || user.status === 404) {
    if (/\bspec\b/i.test(text)) return "specKey";
    if (/\btags?\b/i.test(text)) return "tags";
    if (/scheduledFor|\bdate\b|\bday\b/i.test(text)) return "scheduledFor";
    if (/\btitle\b/i.test(text)) return "title";
    if (/\bcontent\b|description/i.test(text)) return "content";
    if (/\bcategory\b/i.test(text)) return "category";
  }
  return null;
}

/** A thrown API failure as a UserError whose `fields` name the composer field it belongs to. */
function composerFailure(raw: unknown): UserError {
  const user = toUserError(raw, { operation: "todos.create" });
  if (!user) return GENERIC_FAILURE;
  if (user.isUnexpected) return user;
  const field = fieldOfFailure(user);
  if (!field) return user;
  // The server's text shows once, under its field; the summary above the actions stays generic.
  return { ...user, ...FAILED_VALIDATION, message: undefined, fields: { ...user.fields, [field]: user.message ?? user.title } };
}

function validate(values: ComposerValues): Record<string, string> {
  const fields: Record<string, string> = {};
  const title = values.title.trim();
  if (title === "") fields.title = "Enter a title.";
  else if (title.length > QUICK_ADD_MAX_TITLE) fields.title = `The title can have at most ${QUICK_ADD_MAX_TITLE} characters.`;
  const date = (values.inputs?.scheduledFor ?? "").trim();
  if (date !== "" && !(/^\d{4}-\d{2}-\d{2}$/.test(date) && isIsoDate(date))) fields.scheduledFor = "Use a date like 2026-10-24.";
  const spec = (values.inputs?.specKey ?? "").trim();
  if (spec !== "" && !SPEC_KEY.test(spec.toUpperCase())) fields.specKey = "Use a spec key like ALY-57.";
  const tags = values.tags?.tags ?? [];
  if (tags.length > COMPOSER_MAX_TAGS) fields.tags = `A todo can have at most ${COMPOSER_MAX_TAGS} tags.`;
  else if (tags.some((tag) => tag.trim().length > COMPOSER_MAX_TAG_LENGTH)) {
    fields.tags = `A tag can have at most ${COMPOSER_MAX_TAG_LENGTH} characters.`;
  }
  if ((values.texts.content ?? "").length > MAX_CONTENT) fields.content = `The description can have at most ${MAX_CONTENT} characters.`;
  return fields;
}

/** The create call's input from the composer values; absent optional fields are not sent. */
function toCreateInput(values: ComposerValues): CreateTodoInput {
  const input: CreateTodoInput = { title: values.title.trim() };
  const priority = values.fields.priority ?? "";
  if (isPriority(priority)) input.priority = priority;
  const status = values.fields.status ?? "";
  if (isStatus(status) && status !== DEFAULT_STATUS) input.status = status as TodoStatus;
  const category = values.fields.category ?? NO_CATEGORY;
  if (category !== NO_CATEGORY && category !== "") input.category = category;
  const date = (values.inputs?.scheduledFor ?? "").trim();
  if (date !== "") input.scheduledFor = date;
  const tags = [...new Set((values.tags?.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== ""))];
  if (tags.length > 0) input.tags = tags;
  const spec = (values.inputs?.specKey ?? "").trim();
  if (spec !== "") input.specKey = spec.toUpperCase();
  const content = values.texts.content ?? "";
  if (content.trim() !== "") input.content = content;
  return input;
}

export interface TodoComposerProps {
  /** The hero's draft when the composer opened; parsed once, the fields are the user's from then on. */
  seed: QuickAddDraft;
  onClose: () => void;
  /** Called once the todo was created (the screen empties the hero). */
  onCreated?: () => void;
}

/** Mount it only while it is open (it needs a ConfirmProvider, the app shell has one); each mount is a new session. */
export function TodoComposer({ seed, onClose, onCreated }: TodoComposerProps) {
  const { today } = useLocalToday();
  const create = useCreateTodo();
  const [initial] = useState(() => parseQuickAdd(seed.text, { today }));
  const [title, setTitle] = useState(initial.title);
  const [priority, setPriority] = useState<string>(initial.priority ?? DEFAULT_PRIORITY);
  const [status, setStatus] = useState<string>(DEFAULT_STATUS);
  const [category, setCategory] = useState<string>(NO_CATEGORY);
  const [date, setDate] = useState(initial.scheduledFor ?? (initial.someday ? "" : (seed.date ?? "")));
  const [tags, setTags] = useState<string[]>(initial.tags);
  const [specKey, setSpecKey] = useState(initial.specKey ?? "");
  const [content, setContent] = useState("");
  const [error, setError] = useState<UserError | undefined>();

  // Live title limit (the Composer has no counter): the message under the title reads "Title 214/200".
  const titleLength = title.trim().length;
  const liveError: UserError | undefined =
    titleLength > QUICK_ADD_MAX_TITLE
      ? {
          ...FAILED_VALIDATION,
          fields: { title: `Title ${titleLength}/${QUICK_ADD_MAX_TITLE}: shorten it to create the todo.` },
        }
      : undefined;

  const submit = async (values: ComposerValues) => {
    const fields = validate(values);
    if (Object.keys(fields).length > 0) {
      const failure: UserError = { ...FAILED_VALIDATION, fields };
      setError(failure);
      throw failure;
    }
    setError(undefined);
    try {
      await create.mutateAsync(toCreateInput(values));
    } catch (raw) {
      const failure = composerFailure(raw);
      setError(failure);
      throw failure;
    }
    toast("Todo created");
    onCreated?.();
  };

  return (
    <Composer
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      prompt="new todo"
      title={{ value: title, onChange: setTitle, label: "Title", placeholder: "What needs doing?", required: true }}
      fields={[
        { id: "priority", label: "Priority", options: PRIORITY_OPTIONS, value: priority, onChange: setPriority },
        { id: "status", label: "Status", options: STATUS_OPTIONS, value: status, onChange: setStatus },
        { id: "category", label: "Category", options: CATEGORY_OPTIONS, value: category, onChange: setCategory },
      ]}
      inputFields={[
        {
          id: "scheduledFor",
          label: "Date",
          value: date,
          onChange: setDate,
          placeholder: "YYYY-MM-DD (empty = Someday)",
          maxLength: 10,
          mono: true,
        },
        { id: "specKey", label: "Spec key", value: specKey, onChange: setSpecKey, placeholder: "ALY-57", maxLength: 17, mono: true },
      ]}
      tagFields={[{ id: "tags", label: "Tags", value: tags, onChange: setTags, placeholder: "Add a tag, then Enter", mono: true }]}
      textFields={[{ id: "content", label: "Description", value: content, onChange: setContent, placeholder: "Description (optional)" }]}
      submitLabel="Create todo"
      discard={{ title: "Discard this todo?", description: "Anything you typed will be lost.", confirmLabel: "Discard", cancelLabel: "Keep editing" }}
      error={error ?? liveError}
      onSubmit={submit}
    />
  );
}
