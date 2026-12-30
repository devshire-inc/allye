import { useState } from "react";

import { useSearchMembers, useTeamMembers } from "@/hooks/use-users";
import type { PropertyEditorProps } from "@v2/patterns";
import { Button, Input } from "@v2/ui";

// Popover editors of the spec properties (owner, reviewers, option pickers). Rendered by the PropertyPill
// only while its popover is open, so the member lists load on demand.

export interface Option {
  value: string;
  label: string;
  selected?: boolean;
}

export function OptionList({
  label,
  options,
  disabled,
  filterable,
  onPick,
}: {
  label: string;
  options: Option[];
  disabled: boolean;
  filterable?: boolean;
  onPick: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const shown = options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div className="flex flex-col gap-ay-4">
      {filterable ? <Input aria-label={`Search ${label}`} placeholder={`Search ${label.toLowerCase()}`} value={query} onChange={(e) => setQuery(e.target.value)} /> : null}
      <div role="listbox" aria-label={label} className="flex max-h-ay-listbox-max w-ay-listbox flex-col gap-ay-2 overflow-y-auto">
        {shown.length === 0 ? <p className="m-ay-0 p-ay-8 text-ay-sm text-ay-m">None found</p> : null}
        {shown.map((option) => (
          <Button
            key={option.value}
            role="option"
            aria-selected={!!option.selected}
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onPick(option.value)}
            className="justify-start font-normal"
          >
            {option.selected ? `✓ ${option.label}` : option.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function OwnerEditor({ editor, ownerId }: { editor: PropertyEditorProps; ownerId?: string }) {
  const { users } = useSearchMembers({});
  return (
    <OptionList
      label="Owner"
      filterable
      disabled={editor.saving}
      options={users.map((u: { id: string; name: string }) => ({ value: u.id, label: u.name, selected: u.id === ownerId }))}
      onPick={(id) => editor.save(id)}
    />
  );
}

export function ReviewersEditor({ editor, teamId, reviewerIds }: { editor: PropertyEditorProps; teamId: string; reviewerIds: string[] }) {
  const { members } = useTeamMembers(teamId);
  return (
    <OptionList
      label="Reviewers"
      filterable
      disabled={editor.saving}
      options={members.map((m: { id: string; name: string }) => ({ value: m.id, label: m.name, selected: reviewerIds.includes(m.id) }))}
      onPick={(id) => editor.save(id)}
    />
  );
}

