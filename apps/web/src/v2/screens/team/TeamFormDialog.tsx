import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { Composer, type ComposerValues } from "@v2/patterns";
import { notifyError, toast, toUserError, type UserError } from "@v2/ui";

import { generatePrefix } from "@/lib/team-prefix";
import type { TTeam } from "@/types/team";

import type { TeamsTabApi } from "./hooks/use-teams-tab";
import { duplicateTeamField } from "./teams-utils";

type Field = "name" | "prefix";

const INVALID = "Fix the highlighted fields.";
const fieldError = (fields: Partial<Record<Field, string>>): UserError => ({ title: INVALID, fields, isUnexpected: false });

/** v1 `TeamFormDialog.validate`, as the Composer's field-keyed error. */
function validate(name: string, prefix: string): UserError | null {
  const fields: Partial<Record<Field, string>> = {};
  if (!name.trim()) fields.name = "Name is required";
  if (!prefix.trim()) fields.prefix = "Prefix is required";
  else if (prefix.length < 2 || prefix.length > 4) fields.prefix = "Prefix must be 2-4 characters";
  return Object.keys(fields).length > 0 ? fieldError(fields) : null;
}

interface TeamFormProps {
  team: TTeam | null;
  api: Pick<TeamsTabApi, "createTeam" | "updateTeam">;
  onClose: () => void;
}

function TeamForm({ team, api, onClose }: TeamFormProps) {
  const editing = team !== null;
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [prefix, setPrefix] = useState(team?.prefix ?? "");
  // The prefix follows the name until the user edits it (always touched when editing).
  const [prefixTouched, setPrefixTouched] = useState(editing);

  const navigate = useNavigate();
  // The draft lives in this component's state, so a sudo prompt and its one retry (inside `api`) or a
  // rejection leave every value in place.
  const submit = async (values: ComposerValues) => {
    const found = validate(values.title, values.inputs?.prefix ?? "");
    if (found) throw found;
    const input = {
      name: values.title.trim(),
      description: values.texts.description?.trim() || undefined,
      prefix: values.inputs?.prefix ?? "",
    };
    try {
      if (team) {
        await api.updateTeam(team.id, input);
        toast.success("Team updated successfully");
      } else {
        await api.createTeam(input);
        toast.success("Team created successfully");
      }
    } catch (error) {
      const field = duplicateTeamField(error);
      if (field === "name") throw fieldError({ name: "A team with this name already exists" });
      if (field === "prefix") throw fieldError({ prefix: "A team with this prefix already exists" });
      // A plan refusal shows inside the form, where its link can be pressed (ALY-343); no toast.
      const mapped = toUserError(error);
      if (mapped?.code === "PLAN_LIMIT_REACHED") throw mapped;
      // Any other failure: the server's message in a toast (TE7); the Composer stays open with the draft.
      notifyError(error);
      throw error;
    }
  };

  return (
    <Composer
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      prompt={editing ? "Edit Team" : "Create Team"}
      title={{
        id: "name",
        label: "Team name",
        value: name,
        placeholder: "Engineering",
        required: true,
        onChange: (next) => {
          setName(next);
          if (!prefixTouched) setPrefix(generatePrefix(next));
        },
      }}
      inputFields={[
        {
          id: "prefix",
          label: "Key prefix",
          value: prefix,
          placeholder: "ENG",
          maxLength: 4,
          mono: true,
          required: true,
          hint: `Preview: ${prefix || "XXX"}-0001`,
          onChange: (next) => {
            setPrefix(next.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4));
            setPrefixTouched(true);
          },
        },
      ]}
      textFields={[
        { id: "description", label: "Description", value: description, placeholder: "Core product development team...", onChange: setDescription },
      ]}
      submitLabel={editing ? "Save Changes" : "Create Team"}
      onSubmit={submit}
      // The Composer asks before discarding what was typed, then this runs.
      onNavigate={(path) => navigate(path)}
    />
  );
}

export interface TeamFormDialogProps {
  open: boolean;
  /** The team being edited; null creates one. */
  team: TTeam | null;
  api: Pick<TeamsTabApi, "createTeam" | "updateTeam">;
  onClose: () => void;
}

/**
 * Create / edit team (T23-T25, TE7) in the Composer (ALY-120.1): dialog at md and up, bottom sheet below.
 * A 409 naming the name or the prefix shows under its field and a plan refusal inside the form, both with no toast; any other failure shows the
 * server's message in a toast and keeps the draft.
 */
export function TeamFormDialog({ open, team, api, onClose }: TeamFormDialogProps) {
  if (!open) return null;
  return <TeamForm key={team?.id ?? "new"} team={team} api={api} onClose={onClose} />;
}
