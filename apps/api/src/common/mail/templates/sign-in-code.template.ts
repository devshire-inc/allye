import { RenderedMail, renderMail } from "./template-utils.js";

const WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });

export interface SignInCodeMailInput {
  /** Eight digits. */
  code: string;
  purpose: "sign_in" | "confirm";
  validForMinutes: number;
  askedAt: Date;
  userAgent?: string;
}

const COPY = {
  sign_in: { subject: "Your code to sign in to Allye", heading: "Your sign-in code", use: "is your code to sign in to Allye" },
  confirm: {
    subject: "Your code to confirm an action in Allye",
    heading: "Your confirmation code",
    use: "is your code to confirm a sensitive action in your Allye account",
  },
} as const;

/** The first match counts: Edge and Opera also say Chrome, and Chrome also says Safari. */
const BROWSERS: ReadonlyArray<[RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\b(?:Chrome|CriOS)\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];
const SYSTEMS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:iPhone|iPad|iPod)\b/, "iOS"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bMacintosh\b/, "macOS"],
  [/\bLinux\b/, "Linux"],
];

/** Only names of the lists above: whoever asks for a code writes the header, and its text must not reach the mail. */
function browserKind(userAgent = ""): string {
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (!browser) return "an unknown browser";
  return system ? `${browser} on ${system}` : browser;
}

/**
 * The one-time code. No button and no link on purpose, and the code is neither in the subject nor in the preview line,
 * which a locked screen shows.
 */
export function renderSignInCodeMail(input: SignInCodeMailInput): RenderedMail {
  const { subject, heading, use } = COPY[input.purpose];
  // The runtime may join time and AM/PM with a narrow no-break space, which some mail clients show as a box
  const when = WHEN.format(input.askedAt).replace(/\u202f/g, " ");
  const render = (code: string, domain: string) =>
    renderMail(
      {
        subject: () => subject,
        preheader: "Never give this code to anybody.",
        heading,
        intro: () =>
          `${code} ${use}. It works once and for ${input.validForMinutes} minutes. It was asked for on ${when} UTC from ${browserKind(input.userAgent)}.`,
        outro:
          `Type it only on ${domain}. Nobody from Allye will ever ask you for it. If you did not ask for this code, ignore this email and give the code to nobody.`,
      },
      {},
    );
  // The invisible character keeps mail clients from making a link of the domain
  const { html } = render(`<strong style="font-size:24px;letter-spacing:2px;">${input.code}</strong>`, "allye&#8204;.app");
  return { ...render(input.code, "allye.app"), html };
}
