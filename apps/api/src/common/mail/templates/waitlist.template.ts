import { RenderedMail, renderMail } from "./template-utils.js";

/** "You're on the list" mail: no call-to-action button and no link (ALY-237 AC-12, D-45). */
export function renderWaitlistMail(): RenderedMail {
  return renderMail({
    subject: () => "You're on the Allye waitlist",
    preheader: "We will email you the access link when your spot is ready.",
    heading: "You're on the list",
    intro: () => "Thanks for your interest in Allye. We have added you to the waitlist and will email you the access link when it is ready.",
    outro: "If you did not ask to join the waitlist, you can ignore this email.",
  }, {});
}
