import type { Reply } from './fake-api.ts';

export const FIX_URL = 'https://app.allye.app/hq/settings/plan';
export const SENTENCE = `This organization is read-only, so nothing was saved. Fix it at ${FIX_URL}`;
const ENDING = '\nDo not retry: tell the person. Reading, searching and exporting still work.';
const HEADER = 'Error (ORGANIZATION_READ_ONLY): ';

/** What a tool answers when the sentence of the API may be shown. */
export const explained = (sentence = SENTENCE) => ({ text: `${HEADER}${sentence}${ENDING}`, isError: true });
export const withoutAddress = explained('This organization is read-only. Nothing was saved.');

/** The 403 that the API answers to every refused write. */
export function readOnlyReply(message: unknown = SENTENCE, fixUrl: unknown = FIX_URL, reason = 'payment_failed'): Reply {
  const details = { reason, since: '2027-01-01T00:00:00Z', fixUrl };
  return { status: 403, body: { error: { message: { code: 'ORGANIZATION_READ_ONLY', message, details } } } };
}
