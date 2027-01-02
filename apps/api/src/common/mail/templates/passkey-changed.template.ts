import { RenderedMail, renderMail } from "./template-utils.js";

export type PasskeyChange = "added" | "removed" | "reset_by_admin" | "reset_by_admin_with_passkeys";

const WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });

const OWN = { preheader: "If this was you, there is nothing else to do.", after: "If this was you, there is nothing else to do.", doubt: "If it was not you, open" };
const ADMIN = {
  subject: "Your Allye two-step verification was reset",
  preheader: "An administrator of your organization did this.",
  heading: "Your two-step verification was reset",
  after: "You can set it up again in your settings.",
  doubt: "If you did not expect this, ask your administrator. Then open",
};

const COPY: Record<PasskeyChange, { subject: string; preheader: string; heading: string; what: string; after: string; doubt: string }> = {
  added: { ...OWN, subject: "A passkey was added to your Allye account", heading: "A passkey was added", what: "A passkey was added to your Allye account" },
  removed: { ...OWN, subject: "A passkey was removed from your Allye account", heading: "A passkey was removed", what: "A passkey was removed from your Allye account" },
  reset_by_admin: { ...ADMIN, what: "An administrator of your organization reset the two-step verification of your Allye account" },
  reset_by_admin_with_passkeys: { ...ADMIN, what: "An administrator of your organization reset the two-step verification of your Allye account and removed its passkeys" },
};

/**
 * Notice after a passkey was added or removed (ALY-404). It only informs, like the notice of a changed password: no button and no
 * link. It never shows the name of the passkey: whoever adds one chooses it, and could write a message into our mail.
 */
export function renderPasskeyChangedMail(change: PasskeyChange, at: Date, canHavePassword: boolean): RenderedMail {
  const { subject, preheader, heading, what, after, doubt } = COPY[change];
  // The runtime may join time and AM/PM with a narrow no-break space, which some mail clients show as a box
  const when = WHEN.format(at).replace(/\u202f/g, " ");
  return renderMail(
    {
      subject: () => subject,
      preheader,
      heading,
      intro: () => `${what} on ${when} UTC. ${after}`,
      outro:
        `${doubt} Settings > Security in Allye, remove every passkey you do not know, ${canHavePassword ? "change your password, " : ""}and then choose Sign out everywhere. ` +
        `Allye never asks for ${canHavePassword ? "a passkey, a password or a code" : "a passkey or a code"} by email.`,
    },
    {},
  );
}
