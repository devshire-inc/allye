import { RenderedMail, renderMail } from "./template-utils.js";

export interface AccessMailInput {
  /** `<app>/create-account#token=<linkToken>`: the token travels in the URL fragment, never the query. */
  linkUrl: string;
  /** Hours the link stays valid (the reserved slot, 24 or 72). */
  validForHours: number;
  /** Optional Discord invite (valid https only). */
  discordUrl?: string;
}

/** "Your access is ready" mail of the gated alpha (ALY-243 AC-01, AC-12, D-56). No tenant wording. */
export function renderAccessMail(input: AccessMailInput): RenderedMail {
  const hours = Math.max(1, Math.round(input.validForHours));
  return renderMail(
    {
      subject: () => "Your Allye access is ready",
      preheader: "Create your Allye account with your personal access link.",
      heading: "Your access is ready",
      intro: () => `Your spot in the Allye alpha is reserved. Use the button below to create your account. The link is personal and stays valid for ${hours} hours.`,
      action: "Create your account",
      outro: "If you did not ask for access to Allye, you can ignore this email.",
    },
    { linkUrl: input.linkUrl, discordUrl: input.discordUrl },
  );
}
