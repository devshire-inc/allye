import { RenderedMail, renderMail } from "./template-utils.js";

const DAY = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });

export interface BillingGraceMailInput {
  tenantName?: string;
  reason: "payment_failed" | "cancelled" | null;
  readOnlyAt: Date;
}

/**
 * Notice to the owner of an organization when its grace starts (ALY-380 AC-15): why, until when, and how to fix it. It only informs: no
 * button and no link, like the other notices, because "your payment failed, click here" is what a phishing mail looks like.
 */
export function renderBillingGraceMail({ tenantName, reason, readOnlyAt }: BillingGraceMailInput, now: Date = new Date()): RenderedMail {
  // The runtime may join time and AM/PM with a narrow no-break space, which some mail clients show as a box
  const when = `${DAY.format(readOnlyAt).replace(/\u202f/g, " ")} UTC`;
  const failed = reason === "payment_failed";
  const what = (tenant: string) => {
    const organization = tenant || "your organization";
    return failed ? `A payment for the Team plan of ${organization} failed.` : `The subscription of the Team plan of ${organization} ended.`;
  };
  const until = now < readOnlyAt
    ? `Everything keeps working until ${when}. After that the organization is read-only: people can read and export, but not change anything.`
    : `Since ${when} the organization is read-only: people can read and export, but not change anything.`;
  return renderMail(
    {
      subject: (tenant) => `${failed ? "A payment failed" : "The subscription ended"} for ${tenant || "your organization"} on Allye`,
      preheader: "What happens now, and how to fix it.",
      heading: failed ? "A payment failed" : "Your subscription ended",
      intro: (tenant) => `${what(tenant)} ${until} Nothing is deleted.`,
      outro: failed
        ? "To fix it, open Allye, go to Settings, then Plan and usage, and update the card. Allye never asks for card data by email."
        : "To keep the Team plan, open Allye, go to Settings, then Plan and usage, and subscribe again. If you are the only person, you can also move to Free there. Allye never asks for card data by email.",
    },
    { tenantName },
  );
}
