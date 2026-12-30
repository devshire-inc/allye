/**
 * Current legal document versions. Changed in lockstep with the landing pages (BR-08): bumping a value here makes
 * every user owe a fresh acceptance, so it must ship together with the published documents.
 */
export const TERMS_VERSION = "2026-12-30";
export const PRIVACY_VERSION = "2026-12-30";

export const CURRENT_TERMS_VERSIONS = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION } as const;
