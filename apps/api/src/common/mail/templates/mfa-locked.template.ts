import { RenderedMail, renderMail } from "./template-utils.js";

const WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });

/**
 * Notice after wrong second-factor codes locked an account (ALY-337). It only informs: no button, no link, no place and
 * no device (D-02), like the notice of a changed password.
 */
export function renderMfaLockedMail(at: Date, duration: string, passwordsEnded = false): RenderedMail {
  // The runtime may join time and AM/PM with a narrow no-break space, which some mail clients show as a box
  const when = WHEN.format(at).replace(/\u202f/g, " ");
  return renderMail(
    {
      subject: () => "Wrong codes were entered for your Allye account",
      preheader: "If this was you, wait and try again.",
      heading: "Wrong codes were entered",
      intro: () =>
        `Somebody entered several wrong two-step verification codes for your Allye account on ${when} UTC. New codes are refused for ${duration}. If this was you, wait and try again.`,
      outro: passwordsEnded
        ? "If it was not you, somebody may be able to read your mail or use your Google or GitHub account. Secure those accounts now. Allye never asks for a code by email."
        : "If it was not you, somebody may know your password. Open the Allye sign-in page, choose Forgot password and set a new one now. Allye never asks for your password or a code by email.",
    },
    {},
  );
}
