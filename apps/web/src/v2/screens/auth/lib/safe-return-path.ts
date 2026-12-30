import { authReturnPath } from '@/lib/auth-return-path'

// Every navigation sink in the auth screens takes its return path from here. authReturnPath
// already whitelists the origin and the consent shape; this adds the final single-slash / no-backslash /
// no-control-character check on the raw and the percent-decoded forms.

// eslint-disable-next-line no-control-regex
const UNSAFE = /[\\\u0000-\u001f\u007f]/

function acceptable(path: string): boolean {
  return /^\/(?!\/)/.test(path) && !UNSAFE.test(path)
}

export function safeReturnPath(raw: string | null | undefined): string {
  let path: string
  try {
    path = authReturnPath(raw)
  } catch {
    return '/'
  }
  if (!acceptable(path)) return '/'
  let decoded = path
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(decoded)
      if (next === decoded) break
      decoded = next
    } catch {
      return '/'
    }
    if (!acceptable(decoded)) return '/'
  }
  return path
}

/** Decoded, lower-cased pathname without the /hq base; null when it cannot be decoded. */
function bareLowerPath(path: string): string | null {
  let value = path.split(/[?#]/, 1)[0]
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(value)
      if (next === value) break
      value = next
    } catch {
      return null
    }
  }
  value = value.toLowerCase().replace(/\/+$/, '')
  return value === '/hq' ? '' : value.startsWith('/hq/') ? value.slice(3) : value
}

/**
 * Return path after accepting the terms (ALY-244.3): safeReturnPath, except that the accept-terms route itself
 * (or a child, in any case, with or without /hq, query or hash) and the bare /hq base go to the root, so a
 * user who has just accepted never lands back on the form. Other paths are untouched.
 */
export function postTermsReturnPath(raw: string | null | undefined): string {
  const path = safeReturnPath(raw)
  const bare = bareLowerPath(path)
  if (bare === null || bare === '' || bare === '/accept-terms' || bare.startsWith('/accept-terms/')) return '/'
  return path
}
