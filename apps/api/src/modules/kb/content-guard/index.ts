export { validateContent, validateTitle, MAX_TITLE_CHARS } from "./content-guard.js";
export {
  validateContentIsolated,
  splitBlocksIsolated,
  extractLinksIsolated,
  extractAttachmentIdsIsolated,
  configureValidationPool,
  shutdownValidationPool,
  getValidationPoolConfig,
  setWorkerFileForTests,
  resolveIsolatedTimeoutMs,
  DEFAULT_ISOLATED_TIMEOUT_MS,
  MAX_ISOLATED_TIMEOUT_MS,
} from "./content-guard.isolated.js";
export type { IsolatedOptions, ValidationPoolConfig, KbBlockSpan, KbBlockSplit, KbLinkExtraction, KbAttachmentRefExtraction } from "./content-guard.isolated.js";
export { scanSecrets } from "./secret-rules.js";
export {
  parseMarkdown,
  getUnparsedCount,
  measureBlockWork,
  inlineProfile,
  inlineCost,
  exceedsInlineCaps,
  BLOCK_LIMITS,
  resolveMaxCpuMs,
  MAX_CPU_MS_CEILING,
  CpuBudget,
  DEFAULT_MAX_CPU_MS,
  MarkdownComplexityError,
  COMPLEXITY_RULE,
  COMPLEXITY_HINT,
} from "./markdown.js";
export type {
  MarkdownToken,
  MarkdownDefToken,
  MarkdownTokenList,
  MarkdownBlock,
  ParseMarkdownOptions,
  BlockWork,
  InlineProfile,
} from "./markdown.js";
export { KB_CONTENT_RULES } from "./types.js";
export type { KbContentViolation, KbContentRuleName } from "./types.js";
export { extractLinks, MAX_LINK_TARGETS } from "./link-extract.js";
export type { KbExtractedLinks } from "./link-extract.js";
export { extractAttachmentIds, MAX_ATTACHMENT_REFS } from "./attachment-refs.js";
export { kbAttachmentIdOfTarget } from "./content-rules.js";
