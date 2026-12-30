// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const AUTH_DIR = path.resolve(import.meta.dirname, '..', '..')

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full)
    return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : []
  })
}

// A navigation sink may only receive: a string literal, a template whose interpolations are safe
// names (a safeReturnPath result, an encoded safe value, a fixed route), a safeReturnPath call, or
// the safe-named variable itself.
const SAFE_NAME = /^(?:safeReturnPath\(.*\)|encodeURIComponent\(\s*(?:target|safe\w*|returnPath|consentPath)\s*\)|mfaPath|target|safe\w*|returnPath|consentPath)$/

function isSafeArg(arg: string): boolean {
  const text = arg.trim()
  if (/^-?\d+$/.test(text)) return true
  if (/^(['"])[^'"$]*\1$/.test(text)) return true
  if (SAFE_NAME.test(text)) return true
  if (text.startsWith('`') && text.endsWith('`')) {
    const parts = [...text.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1].trim())
    return parts.every((p) => SAFE_NAME.test(p) || /^result\.mfaEnrolled/.test(p))
  }
  const ternary = text.match(/^[^?]+\?\s*(.+?)\s*:\s*(.+)$/)
  if (ternary) return isSafeArg(ternary[1]) && isSafeArg(ternary[2])
  return false
}

function firstArg(source: string, open: number): string {
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    const c = source[i]
    if (c === '(' || c === '[' || c === '{') depth += 1
    if (c === ')' || c === ']' || c === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, i)
    }
    if (c === ',' && depth === 1) return source.slice(open + 1, i)
  }
  return source.slice(open + 1)
}

describe('auth screens navigation sinks', () => {
  it('has no navigate or assign call with an unwrapped value', () => {
    const offenders: string[] = []
    for (const file of sources(AUTH_DIR)) {
      const source = fs.readFileSync(file, 'utf8')
      for (const match of source.matchAll(/\b(?:navigate|location\.assign|location\.replace|location\.href\s*=)\s*\(?/g)) {
        if (match[0].includes('href')) {
          offenders.push(`${path.relative(AUTH_DIR, file)}: ${match[0]}`)
          continue
        }
        const open = match.index + match[0].length - 1
        if (source[open] !== '(') continue
        const arg = firstArg(source, open)
        if (!isSafeArg(arg)) offenders.push(`${path.relative(AUTH_DIR, file)}: ${match[0]}${arg.trim()}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
