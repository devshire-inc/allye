import { RenderedMail, renderMail } from "./template-utils.js";

export interface WelcomeMailInput {
  /** The app login page on the app host. */
  linkUrl: string;
  discordUrl?: string;
}

/** Welcome mail after the account is created (ALY-243 AC-12, D-56). */
export function renderWelcomeMail(input: WelcomeMailInput): RenderedMail {
  return renderMail(
    {
      subject: () => "Welcome to Allye",
      preheader: "Your Allye account is ready. Sign in to get started.",
      heading: "Welcome to Allye",
      intro: () => "Your account has been created. Sign in to start using Allye.",
      action: "Sign in",
      outro: "If you did not create this account, contact the Allye team.",
    },
    { linkUrl: input.linkUrl, discordUrl: input.discordUrl },
  );
}
