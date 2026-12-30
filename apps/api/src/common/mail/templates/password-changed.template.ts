import { RenderedMail, renderMail } from "./template-utils.js";

const WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });

/**
 * Notice after the password of an account changed, in the settings or with a recovery link (ALY-321). No button and no
 * link on purpose (D-03): "your password changed, click here" is what a phishing mail looks like.
 */
export function renderPasswordChangedMail(changedAt: Date): RenderedMail {
  // The runtime may join time and AM/PM with a narrow no-break space, which some mail clients show as a box
  const when = WHEN.format(changedAt).replace(/\u202f/g, " ");
  return renderMail(
    {
      subject: () => "Your Allye password was changed",
      preheader: "If this was you, there is nothing else to do.",
      heading: "Your password was changed",
      intro: () => `The password of your Allye account was changed on ${when} UTC. If this was you, there is nothing else to do.`,
      outro: "If it was not you, open the Allye sign-in page, choose Forgot password and set a new one now. Allye never asks for your password by email.",
    },
    {},
  );
}
