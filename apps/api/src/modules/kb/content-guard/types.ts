/**
 * Outcome of a content-guard rule. Carries the rule NAME only: the offending
 * text or value is never part of it, so it is safe to log and to return to a
 * client. The kb error class (a later slice) wraps it as `KB_INVALID_CONTENT`
 * (or `KB_LIMIT_EXCEEDED` for `limit.content_complexity`).
 */
/** Every rule name the guard can return. */
export const KB_CONTENT_RULES = [
  "secret.private_key",
  "secret.pem_body",
  "secret.aws_access_key",
  "secret.api_token",
  "secret.stripe_key",
  "secret.slack_token",
  "secret.google_api_key",
  "secret.npm_token",
  "secret.gitlab_token",
  "secret.jwt",
  "secret.credentialed_url",
  "content.html_block",
  "content.html_inline",
  "content.html_comment",
  "content.image_target",
  "content.link_target",
  "content.unused_reference",
  "content.duplicate_reference",
  "content.bidi_control",
  "content.zero_width",
  "content.invisible_character",
  "content.variation_selector",
  "content.joiner_run",
  "content.tag_character",
  "content.invalid_input",
  "limit.content_complexity",
  "limit.content_size",
  "limit.content_busy",
  "limit.content_unavailable",
  "title.bidi_control",
  "title.zero_width",
  "title.invisible_character",
  "title.variation_selector",
  "title.tag_character",
] as const;

export type KbContentRuleName = (typeof KB_CONTENT_RULES)[number];

export interface KbContentViolation {
  readonly rule: KbContentRuleName;
}
