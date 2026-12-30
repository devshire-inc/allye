import { MailTemplateInput, RenderedMail, renderMail } from "./template-utils.js";

export function renderRecoveryMail(input: MailTemplateInput): RenderedMail {
  return renderMail(
    {
      subject: () => "Reset your Allye password",
      preheader: "Choose a new password for your Allye account.",
      heading: "Reset your password",
      intro: (tenant) => (tenant ? `We received a request to reset your password for ${tenant}.` : "We received a request to reset your Allye password."),
      action: "Choose a new password",
      outro: "If you did not request this, you can ignore this email; your password stays the same.",
    },
    input,
  );
}
