import { cleanText, safeText } from './safe-text'

/** Characters of the device name shown in rows and pills (BR-11). */
export const DEVICE_NAME_ROW_MAX = 32

export const DEVICE_NAME_FALLBACK = 'unnamed device'

/** One-line, neutralized device name; the result is still rendered as text by React (escaped). */
export function cleanDeviceName(name: string): string {
  return cleanText(name) || DEVICE_NAME_FALLBACK
}

/** Device name for rows and pills: neutralized, then cut to 32 characters with an ellipsis. */
export function rowDeviceName(name: string): string {
  return safeText(name, DEVICE_NAME_ROW_MAX, DEVICE_NAME_FALLBACK)
}

const NAME_SCAN_MAX = 256

/** Device identity for counting: neutralized, lowercased, so "Laptop" and " laptop " are one device. */
export function normalizeDeviceName(name: string): string {
  // Invisible characters are dropped (not turned into spaces) so they cannot split one name in two.
  const stripped = [...name]
    .slice(0, NAME_SCAN_MAX)
    .map((ch) => (/\s/u.test(ch) ? ' ' : cleanText(ch) === '' ? '' : ch))
    .join('')
  return cleanDeviceName(stripped).toLowerCase()
}
