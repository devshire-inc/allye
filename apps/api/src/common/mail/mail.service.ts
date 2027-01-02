import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { LoggerService } from "../logging/logger.service.js";

export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
export const MAIL_SEND_TIMEOUT_MS = 5000;

export type MailType = "invite" | "signup" | "recovery" | "waitlist" | "access" | "welcome" | "password_changed" | "passkey_changed" | "mfa_locked" | "sign_in_code" | "billing_grace";

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  type: MailType;
}

export type MailResult = { ok: true } | { ok: false; code: "MAIL_UNAVAILABLE" };

const UNAVAILABLE: MailResult = { ok: false, code: "MAIL_UNAVAILABLE" };

/**
 * Transactional mail through Resend over HTTPS (ALY-225 D-02): 5 s timeout, no retry, never throws.
 * Logs only `mail_failed` with the mail type and a status or failure code, never the recipient, the
 * body, the key or any provider error text (AC-20). Sends no tracking options (BR-12).
 */
@Injectable()
export class MailService {
  constructor(private readonly config: ConfigService) {}

  async send(message: MailMessage): Promise<MailResult> {
    const apiKey = this.config.get<string>("RESEND_API_KEY")?.trim();
    const from = this.config.get<string>("MAIL_FROM")?.trim();
    if (!apiKey || !from) return this.fail(message.type, "not_configured");

    const replyTo = this.config.get<string>("MAIL_REPLY_TO")?.trim();
    try {
      const response = await fetch(RESEND_EMAILS_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(replyTo ? { reply_to: replyTo } : {}),
        }),
        signal: AbortSignal.timeout(MAIL_SEND_TIMEOUT_MS),
      });
      if (response.ok) return { ok: true };
      return this.fail(message.type, `http_${response.status}`, response.status);
    } catch (error) {
      const name = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network";
      return this.fail(message.type, name);
    }
  }

  private fail(type: MailType, code: string, status?: number): MailResult {
    try {
      LoggerService.logError("mail_failed", {
        service: "MailService",
        method: "send",
        data: { event: "mail_failed", type, code, ...(status !== undefined ? { status } : {}) },
      });
    } catch {
      // logging must never turn a mail failure into an exception
    }
    return UNAVAILABLE;
  }
}
