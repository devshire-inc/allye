import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";

import { useCan } from "@v2/access";
import { useDirtyWork } from "@v2/patterns/shared/dirty-work";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Field,
  Input,
  notifyError,
  Select,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  toast,
  toUserError,
  useConfirm,
  type UserError,
} from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { useIsMobile } from "@/hooks/use-mobile";
import type { TAccessGroup, TTeam, TUser } from "@/types/team";

import type { PendingInviteInfo, useTeamMembers } from "./hooks/use-team-members";

/** The Composer's prompt look (mono, accent, no cursor block): used for the Invite / Edit title. */
const USER_FORM_TITLE_CLASS = "font-mono text-ay-md font-normal tracking-normal text-ay-a";
/** Team option row: pill shape, accent border and fill when selected (Composer pill rows). */
const TEAM_PILL_CLASS = "flex min-h-ay-32 coarse:min-h-ay-52 cursor-pointer items-center gap-ay-8 rounded-ay-pill border px-ay-12 text-ay-md";
const TEAM_PILL_ON = "border-ay-a bg-ay-as text-ay-t";
const TEAM_PILL_OFF = "border-ay-b bg-ay-p text-ay-t2 hover:bg-ay-r";
const DISCARD = { title: "Discard changes?", confirmLabel: "Discard", cancelLabel: "Keep editing" } as const;

function PromptTitle({ children }: { children: string }) {
  return (
    <>
      <span aria-hidden="true">{"> "}</span>
      {children}
    </>
  );
}

type Members = ReturnType<typeof useTeamMembers>;

interface FormValues {
  name: string;
  email: string;
  teamIds: string[];
  accessGroupId: string;
}

type FormErrors = Partial<Record<keyof FormValues, string>>;

/** v1 `UserFormDialog.validate`. */
function validate(values: FormValues): FormErrors {
  const errors: FormErrors = {};
  if (!values.name.trim()) errors.name = "Name is required";
  else if (values.name.trim().split(/\s+/).length < 2) errors.name = "Please enter first and last name";
  if (!values.email.trim()) errors.email = "Email is required";
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = "Invalid email format";
  if (values.teamIds.length === 0) errors.teamIds = "Select at least one team";
  if (!values.accessGroupId) errors.accessGroupId = "Access group is required";
  return errors;
}

function initialValues(user: TUser | null, accessGroups: TAccessGroup[]): FormValues {
  if (user) {
    return {
      name: user.name,
      email: user.email,
      teamIds: user.team_members?.map((tm) => tm.team_id) || (user.team_id ? [user.team_id] : []),
      accessGroupId: user.access_group_id || "",
    };
  }
  return { name: "", email: "", teamIds: [], accessGroupId: accessGroups.find((g) => g.is_default)?.id || "" };
}

interface UserFormProps {
  user: TUser | null;
  teams: TTeam[];
  accessGroups: TAccessGroup[];
  saving: boolean;
  onSubmit: (values: FormValues) => Promise<UserError | null>;
  /** Closes the dialog without saving (the refusal's link leaves the form). */
  onDiscard: () => void;
  onCancel: () => void;
  /** An invite whose user was created but whose other teams failed: its fields are locked. */
  pending: PendingInviteInfo | null;
  onStartOver: () => void;
  Footer: typeof DialogFooter;
}

function UserForm({ user, teams, accessGroups, saving, onSubmit, onDiscard, onCancel, pending, onStartOver, Footer }: UserFormProps) {
  const editing = user !== null;
  const canChangeGroup = useCan("team.access-group.change");
  const [values, setValues] = useState<FormValues>(() => initialValues(user, accessGroups));
  const [errors, setErrors] = useState<FormErrors>({});
  // Values that differ from the opening ones hold the stale-chunk reload back; the form unmounts on close (ALY-292.2, AC-04).
  const [opening] = useState(() => JSON.stringify(values));
  useDirtyWork(JSON.stringify(values) !== opening);

  const [refusal, setRefusal] = useState<UserError | null>(null);
  const navigate = useNavigate();
  const confirm = useConfirm();
  // The refusal's link leaves the form: ask before the typed values are lost (ALY-343, BR-06).
  const leave = async (path: string) => {
    if (!(await confirm(DISCARD))) return;
    onDiscard();
    navigate(path);
  };

  const locked = !editing && pending !== null;
  const teamLocked = (teamId: string) => Boolean(pending?.added.includes(teamId));

  const toggleTeam = (teamId: string) =>
    setValues((prev) => ({
      ...prev,
      teamIds: prev.teamIds.includes(teamId) ? prev.teamIds.filter((id) => id !== teamId) : [...prev.teamIds, teamId],
    }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = validate(values);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setRefusal(null);
    void onSubmit(values).then(setRefusal);
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-ay-14">
      {locked ? (
        <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b2 bg-ay-r p-ay-12 text-ay-sm text-ay-t2">
          User already created; only the remaining teams can change.
        </p>
      ) : null}
      <Field label="Name *" error={errors.name}>
        <Input disabled={locked} value={values.name} placeholder="John Doe" onChange={(e) => setValues({ ...values, name: e.target.value })} />
      </Field>
      <Field label="Email *" error={errors.email}>
        <Input
          type="email"
          value={values.email}
          placeholder="john@company.com"
          disabled={editing || locked}
          onChange={(e) => setValues({ ...values, email: e.target.value })}
        />
      </Field>
      <fieldset className="m-ay-0 flex flex-col gap-ay-6 border-0 p-ay-0" aria-describedby={errors.teamIds ? "user-form-teams-error" : undefined}>
        <legend className="mb-ay-6 font-mono text-ay-xs text-ay-m">Teams *</legend>
        <div data-part="team-pills" className="flex flex-col gap-ay-6">
          {teams.map((team) => (
            <label key={team.id} data-selected={values.teamIds.includes(team.id) || undefined} className={cn(TEAM_PILL_CLASS, values.teamIds.includes(team.id) ? TEAM_PILL_ON : TEAM_PILL_OFF)}>
              <Checkbox checked={values.teamIds.includes(team.id)} disabled={teamLocked(team.id)} onCheckedChange={() => toggleTeam(team.id)} aria-label={team.name} />
              <span className="flex-1">{team.name}</span>
              {team.prefix ? <span className="font-mono text-ay-2xs text-ay-m">{team.prefix}</span> : null}
            </label>
          ))}
        </div>
        {values.teamIds.length > 0 ? (
          <p className="m-ay-0 text-ay-xs text-ay-m">
            {values.teamIds.length} team{values.teamIds.length > 1 ? "s" : ""} selected
          </p>
        ) : null}
        {errors.teamIds ? (
          <p id="user-form-teams-error" role="alert" className="m-ay-0 text-ay-xs text-ay-red">
            {errors.teamIds}
          </p>
        ) : null}
      </fieldset>
      <Field label="Access Group *" error={errors.accessGroupId}>
        <Select
          value={values.accessGroupId}
          placeholder="Select access group"
          disabled={(editing && !canChangeGroup) || locked}
          onValueChange={(accessGroupId) => setValues({ ...values, accessGroupId })}
          options={accessGroups.map((g) => ({ value: g.id, label: `${g.name}${g.is_default ? " (default)" : ""}` }))}
        />
      </Field>
      {refusal ? <ErrorState variant="inline" error={refusal} onNavigate={(path) => void leave(path)} /> : null}
      <Footer>
        {locked ? (
          <Button type="button" variant="ghost" onClick={onStartOver} disabled={saving}>
            Start over
          </Button>
        ) : null}
        <Button type="button" variant="secondary" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" loading={saving}>
          {saving ? (editing ? "Saving..." : "Sending...") : editing ? "Save Changes" : "Send Invite"}
        </Button>
      </Footer>
    </form>
  );
}

export interface UserFormDialogProps {
  open: boolean;
  /** The user being edited; null opens the invite form. */
  user: TUser | null;
  members: Pick<Members, "teams" | "accessGroups" | "inviteUser" | "editUser" | "resetInvite" | "pendingInvite">;
  onClose: () => void;
}

/**
 * Invite / edit user (T10-T13, TE4, TE12, TE13). Centered dialog on desktop, bottom sheet on phone and tablet
 * (prototype Team and M-Team). The save runs the extracted requests of `useTeamMembers`; a failure keeps the
 * form open and shows the server's message.
 */
export function UserFormDialog({ open, user, members, onClose }: UserFormDialogProps) {
  const mobile = useIsMobile();
  const [saving, setSaving] = useState(false);
  const editing = user !== null;
  const title = editing ? "Edit User" : "Invite User";
  const description = editing ? "Update user information and permissions." : "Send an invitation to join the workspace.";

  const close = () => {
    if (saving) return;
    members.resetInvite();
    onClose();
  };

  /** Resolves with the plan refusal the form shows; every other failure is a toast. */
  const save = async (values: FormValues): Promise<UserError | null> => {
    setSaving(true);
    try {
      if (user) {
        await members.editUser(user, { name: values.name.trim(), teamIds: values.teamIds, accessGroupId: values.accessGroupId });
        toast.success("User updated successfully");
      } else {
        await members.inviteUser({
          email: values.email.trim().toLowerCase(),
          name: values.name.trim(),
          teamIds: values.teamIds,
          accessGroupId: values.accessGroupId,
        });
        toast.success("Invitation sent successfully");
      }
      onClose();
    } catch (error) {
      // A plan refusal shows inside the form, where its link can be pressed (ALY-343).
      const mapped = toUserError(error);
      if (mapped?.code === "PLAN_LIMIT_REACHED") return mapped;
      notifyError(error);
    } finally {
      setSaving(false);
    }
    return null;
  };

  const form = (Footer: typeof DialogFooter) => (
    <UserForm
      key={user?.id ?? "new"}
      user={user}
      teams={members.teams}
      accessGroups={members.accessGroups}
      saving={saving}
      onSubmit={save}
      onCancel={close}
      onDiscard={close}
      pending={members.pendingInvite}
      onStartOver={members.resetInvite}
      Footer={Footer}
    />
  );

  if (mobile) {
    return (
      <Sheet open={open} onOpenChange={(next) => !next && close()}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle className={USER_FORM_TITLE_CLASS}>
              <PromptTitle>{title}</PromptTitle>
            </SheetTitle>
            <SheetDescription>{description}</SheetDescription>
          </SheetHeader>
          {form(SheetFooter as typeof DialogFooter)}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className={USER_FORM_TITLE_CLASS}>
            <PromptTitle>{title}</PromptTitle>
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {form(DialogFooter)}
      </DialogContent>
    </Dialog>
  );
}
