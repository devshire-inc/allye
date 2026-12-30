/**
 * Safe prompt rendering (ALY-36 AC-09, AC-10, D-11).
 *
 * - renderPrompt substitutes `{{KEY}}` placeholders in ONE pass over the
 *   template with a replacer FUNCTION, so `$&`, `$1`, `$$` in a value stay
 *   literal and a value containing `{{other}}` is never scanned again.
 *   An unknown placeholder is left as is (it does not throw).
 * - serializeJsonFrame / serializeCandidatesFrame turn untrusted memory text
 *   into escaped JSON DATA inside a fixed delimiter pair, so text inside a
 *   memory can never close or fake the frame or a markdown fence.
 */

const PLACEHOLDER = /\{\{([A-Za-z0-9_]+)\}\}/g;

export function renderPrompt(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(PLACEHOLDER, (whole: string, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : whole,
  );
}

export const CANDIDATES_FRAME_TAG = "candidates_json";
export const NEW_MEMORY_FRAME_TAG = "new_memory_json";

const FRAME_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
  "`": "\\u0060",
};

/** `<`, `>`, `&`, U+2028/9 and backticks only ever occur inside JSON strings. */
function escapeJsonForFrame(json: string): string {
  return json.replace(/[<>&\u2028\u2029`]/g, (ch) => FRAME_ESCAPES[ch]);
}

export function serializeJsonFrame(tag: string, data: unknown): string {
  const json = escapeJsonForFrame(JSON.stringify(data));
  return `<${tag}>\n${json}\n</${tag}>`;
}

export function serializeCandidatesFrame(items: unknown[]): string {
  return serializeJsonFrame(CANDIDATES_FRAME_TAG, items);
}
