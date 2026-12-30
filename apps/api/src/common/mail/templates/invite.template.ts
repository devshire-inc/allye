import { MailTemplateInput, RenderedMail, renderMail } from "./template-utils.js";

export function renderInviteMail(input: MailTemplateInput): RenderedMail {
  return renderMail(
    {
      subject: (tenant) => (tenant ? `You were invited to ${tenant} on Allye` : "You were invited to Allye"),
      preheader: "Accept your invitation to join Allye.",
      heading: "You have been invited",
      intro: (tenant) => (tenant ? `You were invited to join ${tenant} on Allye.` : "You were invited to join Allye."),
      action: "Accept the invitation",
      outro: "If you were not expecting this invitation, you can ignore this email.",
    },
    input,
  );
}
