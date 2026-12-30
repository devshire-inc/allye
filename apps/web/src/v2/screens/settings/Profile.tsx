import { format } from "date-fns";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";
import { useDirtyWork } from "@v2/patterns/shared/dirty-work";
import { Avatar, Button, EmptyState, IconButton, Input, Pill, Select, notifyError, type PillTone } from "@v2/ui";

import type { TProfileData, TUserProfile } from "@/types/profile.types";
import { LANGUAGES } from "@/types/settings";

import { useProfileSettings } from "./hooks/use-profile-settings";
import { ExportDataCard } from "./ExportDataCard";
import { InviteCodesCard } from "./InviteCodesCard";
import { PasswordDialog } from "./PasswordDialog";
import { InfoRow, PanelLabel } from "./settings-ui";
import { ICON_INLINE } from "./icon-sizes";

type Optimistic = Partial<Pick<TUserProfile, "name" | "language">>;

const STATUS_TONE: Record<TUserProfile["status"], PillTone> = { active: "green", inactive: "red", pending: "warn" };
const LANGUAGE_OPTIONS = LANGUAGES.map(({ value, label }) => ({ value, label }));

const dateOrNA = (value: string) => (value ? format(new Date(value), "MMMM d, yyyy") : "N/A");

function Card({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-ay-14 rounded-ay-16 border border-ay-b bg-ay-p p-ay-20">
      <PanelLabel>{label}</PanelLabel>
      {children}
    </div>
  );
}

/** Profile tab (S10 to S13, AC-06): inline name edit and language with optimistic rollback, read-only info. */
export function ProfileSection({ mobile }: { mobile: boolean }) {
  const { profile, updateName, updateLanguage, changePassword } = useProfileSettings();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState<"name" | "language" | null>(null);
  const [optimistic, setOptimistic] = useState<Optimistic>({});
  const [passwordOpen, setPasswordOpen] = useState(false);

  // Drop an optimistic value once the real profile caught up with it (refreshUser lands after the mutation).
  const previous = useRef<TUserProfile | undefined>(profile?.user);
  const user = profile?.user;
  useEffect(() => {
    const before = previous.current;
    previous.current = user;
    if (!user || !before) return;
    setOptimistic((current) => {
      const next = { ...current };
      for (const key of Object.keys(next) as Array<keyof Optimistic>) if (user[key] !== before[key]) delete next[key];
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [user]);

  // A name edit that differs from the saved name holds the stale-chunk reload back (ALY-292.2, AC-04).
  useDirtyWork(editing && draft.trim() !== (optimistic.name ?? user?.name ?? ""));

  if (!profile || !user) {
    return <EmptyState title="Profile unavailable" description="Your profile could not be loaded. Reload the page to try again." />;
  }

  const shown = { ...user, ...optimistic };
  const rollback = (field: keyof Optimistic) =>
    setOptimistic((current) => {
      const next = { ...current };
      delete next[field];
      return next;
    });

  const saveName = async () => {
    const name = draft.trim();
    setEditing(false);
    if (!name || name === shown.name) return;
    setOptimistic((current) => ({ ...current, name }));
    setSaving("name");
    try {
      await updateName(name);
    } catch (error) {
      rollback("name");
      notifyError(error, { operation: "settings.profile.name" });
    } finally {
      setSaving(null);
    }
  };

  const saveLanguage = async (value: string) => {
    const language = value as TUserProfile["language"];
    setOptimistic((current) => ({ ...current, language }));
    setSaving("language");
    try {
      await updateLanguage(language);
    } catch (error) {
      rollback("language");
      notifyError(error, { operation: "settings.profile.language" });
    } finally {
      setSaving(null);
    }
  };

  const nameRow = editing ? (
    <div className="flex items-center gap-ay-6">
      <Input
        aria-label="Name"
        size="sm"
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void saveName();
          if (e.key === "Escape") setEditing(false);
        }}
      />
      <IconButton label="Save name" size="sm" icon={<PixelIcon name="check" size={ICON_INLINE} />} onClick={() => void saveName()} />
      <IconButton label="Cancel editing name" size="sm" icon={<PixelIcon name="close" size={ICON_INLINE} />} onClick={() => setEditing(false)} />
    </div>
  ) : (
    <div className="flex items-center gap-ay-6">
      <span className="truncate text-ay-xl font-bold text-ay-t">{shown.name}</span>
      {saving === "name" ? (
        <span role="status" aria-label="Saving name" className="text-ay-m">
          <PixelIcon name="loader" size={ICON_INLINE} />
        </span>
      ) : (
        <IconButton
          label="Edit name"
          size="sm"
          icon={<PixelIcon name="edit" size={ICON_INLINE} />}
          onClick={() => {
            setDraft(shown.name);
            setEditing(true);
          }}
        />
      )}
    </div>
  );

  const personal = (
    <Card label="PERSONAL INFORMATION">
      <div className="flex items-center gap-ay-14">
        <Avatar name={shown.name} size="xl" />
        <div className="flex min-w-0 flex-col gap-ay-4">
          {nameRow}
          <span className="truncate font-mono text-ay-sm text-ay-m">{user.email}</span>
        </div>
      </div>
      <InfoRow label="Language">
        <Select
          size="sm"
          aria-label="Language"
          value={shown.language}
          disabled={saving === "language"}
          options={LANGUAGE_OPTIONS}
          onValueChange={(value) => void saveLanguage(value)}
          wrapperClassName="max-w-ay-nav-menu"
        />
      </InfoRow>
      <InfoRow label="Status">
        <Pill size="sm" tone={STATUS_TONE[user.status]}>
          {user.status}
        </Pill>
      </InfoRow>
    </Card>
  );

  const organization = <OrganizationRows profile={profile} />;
  const account = <AccountRows user={user} />;

  return (
    <section className="grid max-w-5xl animate-ay-rise grid-cols-1 gap-ay-16 motion-reduce:animate-none md:grid-cols-2">
      {personal}
      {mobile ? (
        <Card label="ORGANIZATION & ACCOUNT">
          {organization}
          {account}
        </Card>
      ) : (
        <>
          <Card label="ORGANIZATION">{organization}</Card>
          <Card label="ACCOUNT">{account}</Card>
        </>
      )}
      <InviteCodesCard />
      <div className="flex items-center gap-ay-14 rounded-ay-16 border border-ay-b bg-ay-p p-ay-20">
        <div className="flex flex-1 flex-col gap-ay-4">
          <PanelLabel>PASSWORD</PanelLabel>
          <span className="text-ay-t2">Change your account password</span>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setPasswordOpen(true)}>
          Change
        </Button>
      </div>
      <ExportDataCard />
      <PasswordDialog open={passwordOpen} onOpenChange={setPasswordOpen} onChangePassword={changePassword} />
    </section>
  );
}

function OrganizationRows({ profile }: { profile: TProfileData }) {
  const { tenant, team } = profile;
  return (
    <>
      <InfoRow label="Organization">
        <span className="flex flex-wrap items-center gap-ay-8">
          <strong>{tenant.name}</strong>
          <Pill size="sm">{tenant.type}</Pill>
        </span>
      </InfoRow>
      <InfoRow label="Plan">
        <span className="flex flex-wrap items-center gap-ay-8">
          {tenant.plan.name}
          <Pill size="sm" tone={tenant.plan.type === "paid" ? "accent" : "neutral"}>
            {tenant.plan.type}
          </Pill>
        </span>
      </InfoRow>
      {team ? (
        <InfoRow label="Team">
          <span className="flex flex-col">
            <span>{team.name}</span>
            {team.description ? <span className="text-ay-sm text-ay-m">{team.description}</span> : null}
          </span>
        </InfoRow>
      ) : null}
    </>
  );
}

function AccountRows({ user }: { user: TUserProfile }) {
  return (
    <>
      <InfoRow label="Member since">{dateOrNA(user.created_at)}</InfoRow>
      <InfoRow label="Last updated">{dateOrNA(user.updated_at)}</InfoRow>
    </>
  );
}
