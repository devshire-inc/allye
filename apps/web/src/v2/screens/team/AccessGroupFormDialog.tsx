import { useState } from "react";

import { Composer, type ComposerValues } from "@v2/patterns";
import { notifyError, toast, type UserError } from "@v2/ui";

import type { TAccessGroup } from "@/types/team";

import type { AccessGroupsApi } from "./hooks/use-access-groups";

const YES = "yes";
const NO = "no";

interface GroupFormProps {
  group: TAccessGroup | null;
  api: Pick<AccessGroupsApi, "createGroup" | "updateGroup">;
  onClose: () => void;
}

function GroupForm({ group, api, onClose }: GroupFormProps) {
  const editing = group !== null;
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [isDefault, setIsDefault] = useState(group?.is_default ?? false);

  // The draft lives in this component's state, so a sudo prompt and its one retry (inside `api`) or a
  // rejection leave every value in place.
  const submit = async (values: ComposerValues) => {
    if (!values.title.trim()) {
      throw { title: "Fix the highlighted fields.", fields: { name: "Name is required" }, isUnexpected: false } satisfies UserError;
    }
    const input = {
      name: values.title.trim(),
      description: values.texts.description?.trim() || undefined,
      is_default: values.fields.is_default === YES,
    };
    try {
      if (group) {
        await api.updateGroup(group.id, input);
        toast.success("Access group updated");
      } else {
        await api.createGroup(input);
        toast.success("Access group created");
      }
    } catch (error) {
      // The server's message in a toast (TE9); the Composer stays open with the draft.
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
      prompt={editing ? "Edit Access Group" : "Create Access Group"}
      title={{ id: "name", label: "Group name", value: name, placeholder: "Administrators", required: true, onChange: setName }}
      textFields={[
        {
          id: "description",
          label: "Description",
          value: description,
          placeholder: "Full access to all features and settings...",
          onChange: setDescription,
        },
      ]}
      fields={[
        {
          id: "is_default",
          label: "Default group",
          value: isDefault ? YES : NO,
          onChange: (next) => setIsDefault(next === YES),
          options: [
            { value: YES, label: "Yes" },
            { value: NO, label: "No" },
          ],
        },
      ]}
      submitLabel={editing ? "Save Changes" : "Create Group"}
      onSubmit={submit}
    />
  );
}

export interface AccessGroupFormDialogProps {
  open: boolean;
  /** The group being edited; null creates one. */
  group: TAccessGroup | null;
  api: Pick<AccessGroupsApi, "createGroup" | "updateGroup">;
  onClose: () => void;
}

/** Create / edit access group (T28, TE9) in the Composer (ALY-120.1): dialog at md and up, bottom sheet below. */
export function AccessGroupFormDialog({ open, group, api, onClose }: AccessGroupFormDialogProps) {
  if (!open) return null;
  return <GroupForm key={group?.id ?? "new"} group={group} api={api} onClose={onClose} />;
}
