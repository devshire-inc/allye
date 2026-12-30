import { MailTemplateInput, RenderedMail, renderMail } from "./template-utils.js";

export function renderSignupMail(input: MailTemplateInput): RenderedMail {
  return renderMail(
    {
      subject: () => "Confirm your Allye account",
      preheader: "Confirm your email to finish creating your Allye account.",
      heading: "Confirm your email",
      intro: (tenant) => (tenant ? `Confirm your email to finish creating your account for ${tenant}.` : "Confirm your email to finish creating your Allye account."),
      action: "Confirm email",
      outro: "If you did not create an account, you can ignore this email.",
    },
    input,
  );
}
