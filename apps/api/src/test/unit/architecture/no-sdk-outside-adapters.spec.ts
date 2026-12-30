import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Scope: only the Google and OpenAI SDKs (cohere-ai is deliberately out of
 * scope of AC-03; the reranker keeps it).
 *
 * ALY-37 AC-03 (reflection): no import, require, dynamic import or
 * `import type` of the Google or OpenAI SDK outside
 * src/modules/llm/infrastructure/**. The scan reads the real file system, and
 * a negative case on synthetic text proves the detector cannot pass vacuously.
 */
const SRC_ROOT = join(__dirname, '..', '..', '..');
const ADAPTER_DIR = ['modules', 'llm', 'infrastructure'].join(sep);
const TEST_DIR = 'test';

/** .ts plus plain JS: a .js/.mjs/.cjs file must not be a way around the rule. */
const SOURCE_EXT = /\.(ts|js|mjs|cjs)$/;

const SDK_NAMES = ['@google/generative-ai', 'openai'];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Matches the SDK package or any subpath ("openai/resources") in a quoted specifier. */
const SPECIFIER = `['"\`](?:${SDK_NAMES.map(escapeRe).join('|')})(?:/[^'"\`]*)?['"\`]`;
const PATTERNS: RegExp[] = [
  new RegExp(`\\bfrom\\s*${SPECIFIER}`), // import ... from / import type ... from / export ... from
  new RegExp(`\\bimport\\s*${SPECIFIER}`), // side-effect import
  new RegExp(`\\bimport\\s*\\(\\s*${SPECIFIER}`), // dynamic import
  new RegExp(`\\brequire\\s*\\(\\s*${SPECIFIER}`), // CommonJS require
  new RegExp(`\\bimport\\s+\\w+\\s*=\\s*require\\s*\\(\\s*${SPECIFIER}`), // import x = require()
];

function referencesSdk(source: string): boolean {
  return PATTERNS.some((p) => p.test(source));
}

/**
 * Calls of require( / import( / createRequire( whose first argument is NOT a
 * plain string literal (a variable or template would hide the package name
 * from the literal rule above). Returns "call + following text" snippets.
 */
function nonLiteralModuleCalls(source: string): string[] {
  const out: string[] = [];
  const call = /\b(?:require|import|createRequire)\s*\(/g;
  const literalArg = /^\s*(['"])[^'"`$\\\n]*\1\s*[,)]/;
  let m: RegExpExecArray | null;
  while ((m = call.exec(source)) !== null) {
    const rest = source.slice(m.index + m[0].length, m.index + m[0].length + 160);
    if (!literalArg.test(rest)) out.push(source.slice(m.index, m.index + m[0].length + 40).replace(/\s+/g, ' '));
  }
  return out;
}

/**
 * Dynamic code construction (a string can hide an import from every rule):
 * `Function(`, `new Function(` and `eval(`, not `.Function(` member calls,
 * identifiers ending in those words, or the TS type `Function`. Returns the
 * argument text that follows each call (whitespace collapsed).
 */
function dynamicCodeCalls(source: string): string[] {
  const out: string[] = [];
  const call = /(?<![.\w$])(?:new\s+)?Function\s*\(|(?<![.\w$])eval\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = call.exec(source)) !== null) {
    const start = m.index + m[0].length;
    out.push(source.slice(start, start + 160).replace(/\s+/g, ' ').trim());
  }
  return out;
}

/**
 * Existing legitimate uses found by grep, each justified. A new entry needs a
 * reviewer: it is a hole in the rule.
 */
const NON_LITERAL_ALLOWLIST: Array<{ file: string; snippet: RegExp; why: string }> = [
  {
    file: join('modules', 'skills', 'skills.controller.ts'),
    snippet: /^import\s*\(@Request\(\)/,
    why: 'a controller METHOD named import(): a declaration, not a module load',
  },
  {
    file: join('modules', 'skills', 'dto', 'create-skill.dto.ts'),
    snippet: /^import \(relative/,
    why: 'text inside a Swagger description string',
  },
  {
    file: join('modules', 'api-catalog', 'api-catalog.service.ts'),
    snippet: /^require\(\) by TypeScript/,
    why: 'prose in a comment ("... transformed to require() by TypeScript")',
  },
];

/** Exact first argument of each allowed call, per file. Anything else in these files fails too. */
const DYNAMIC_CODE_ALLOWLIST: Array<{ file: string; arg: RegExp; why: string }> = [
  {
    file: join('modules', 'api-catalog', 'api-catalog.service.ts'),
    arg: /^'return import\("@scalar\/openapi-parser"\)'\s*[,)]/,
    why: "bare Function('return import(\"@scalar/openapi-parser\")')() keeps a native ESM import from being compiled to require(): a literal, not an SDK",
  },
  {
    file: join('modules', 'oauth', 'infrastructure', 'oidc-provider-loader.ts'),
    arg: /^"return import\('oidc-provider'\)"\s*[,)]/,
    why: "new Function(\"return import('oidc-provider')\") native ESM bridge for oidc-provider: a literal, not an SDK",
  },
];

function isAllowedDynamicCall(file: string, argText: string): boolean {
  return DYNAMIC_CODE_ALLOWLIST.some((a) => a.file === file && a.arg.test(argText));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (SOURCE_EXT.test(name)) out.push(full);
  }
  return out;
}

describe('no provider SDK outside the LLM adapters (AC-03)', () => {
  const files = walk(SRC_ROOT)
    .map((f) => relative(SRC_ROOT, f))
    .filter((f) => !f.startsWith(TEST_DIR + sep));

  it('scans the real source tree (guards the reflection itself)', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(join('modules', 'llm', 'infrastructure', 'gemini-llm.adapter.ts'));
    // The adapters do import the SDK: the detector must see it there.
    const adapter = readFileSync(join(SRC_ROOT, 'modules', 'llm', 'infrastructure', 'gemini-llm.adapter.ts'), 'utf8');
    expect(referencesSdk(adapter)).toBe(true);
  });

  it.each([
    ["import { X } from '@google/generative-ai';"],
    ['import type { X } from "@google/generative-ai";'],
    ['import OpenAI from "openai";'],
    ['import "openai";'],
    ['const x = require("openai");'],
    ['const m = await import("@google/generative-ai");'],
    ['import sdk = require("@google/generative-ai");'],
    ['export { X } from "openai/resources";'],
  ])('detects %s', (line) => {
    expect(referencesSdk(line)).toBe(true);
  });

  it.each([
    ["import { X } from './openai-compat.js';"],
    ['// the openai package is only used in the adapters'],
    ['const name = "openai-client";'],
  ])('does not flag %s', (line) => {
    expect(referencesSdk(line)).toBe(false);
  });

  it.each([
    ['const m = "openai"; require(m);'],
    ['await import(name);'],
    ['const r = createRequire(import.meta.url);'],
    ['require("@google/" + "generative-ai");'],
    ['import(`@google/${pkg}`);'],
  ])('flags a non-literal module call: %s', (line) => {
    expect(nonLiteralModuleCalls(line).length).toBeGreaterThan(0);
  });

  it.each([
    ['const fs = require("fs");'],
    ["await import('./dto/update-user.dto.js');"],
    ['await import(\n  "./dto/x.js"\n);'],
  ])('accepts a literal module call: %s', (line) => {
    expect(nonLiteralModuleCalls(line)).toEqual([]);
  });

  it.each([
    ['new Function("return import(x)")'],
    ["Function('return imp'+'ort(\"open'+'ai\")')()"],
    ['const f = (Function(\n  "return 1",\n))'],
    ['eval(code)'],
  ])('flags dynamic code: %s', (src) => {
    expect(dynamicCodeCalls(src)).toHaveLength(1);
  });

  it.each([
    ['const retrieval = 1; medieval(2)'],
    ['const t: Function = () => 1;'],
    ['x.Function(1)'],
    ['// the Function constructor is avoided'],
    ['isFunction(1)'],
  ])('ignores %s', (src) => {
    expect(dynamicCodeCalls(src)).toEqual([]);
  });

  it('the allowlist is by exact call text AND file, not by file alone', () => {
    const apiFile = join('modules', 'api-catalog', 'api-catalog.service.ts');
    const oidcFile = join('modules', 'oauth', 'infrastructure', 'oidc-provider-loader.ts');
    const call = (src: string) => dynamicCodeCalls(src)[0];
    // the two real strings pass in their own files
    expect(isAllowedDynamicCall(apiFile, call(`Function(\n  'return import("@scalar/openapi-parser")',\n)()`))).toBe(true);
    expect(isAllowedDynamicCall(oidcFile, call(`new Function("return import('oidc-provider')")`))).toBe(true);
    // a different string in an allowlisted file fails
    expect(isAllowedDynamicCall(oidcFile, call('new Function(x)'))).toBe(false);
    expect(isAllowedDynamicCall(apiFile, call(`Function('return import("openai")')()`))).toBe(false);
    // the right string in the wrong file fails
    expect(isAllowedDynamicCall(join('modules', 'x.ts'), call(`new Function("return import('oidc-provider')")`))).toBe(false);
    // a bare Function() outside the adapters fails
    expect(isAllowedDynamicCall(join('modules', 'x.ts'), call(`Function('return imp'+'ort("open'+'ai")')()`))).toBe(false);
  });

  it('also detects the SDK in a .js/.mjs/.cjs source', () => {
    expect(SOURCE_EXT.test('x.mjs')).toBe(true);
    expect(SOURCE_EXT.test('x.cjs')).toBe(true);
    expect(SOURCE_EXT.test('x.js')).toBe(true);
    expect(SOURCE_EXT.test('x.json')).toBe(false);
    expect(referencesSdk("const { OpenAI } = require('openai');")).toBe(true);
  });

  it('has no non-literal require/import/createRequire call outside the adapters (allowlist is justified)', () => {
    const offenders: string[] = [];
    for (const f of files.filter((x) => !x.startsWith(ADAPTER_DIR + sep))) {
      for (const snippet of nonLiteralModuleCalls(readFileSync(join(SRC_ROOT, f), 'utf8'))) {
        const allowed = NON_LITERAL_ALLOWLIST.some((a) => a.file === f && a.snippet.test(snippet));
        if (!allowed) offenders.push(`${f}: ${snippet}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('sees the real bridges (bare Function( and new Function() so the allowlist is not dead)', () => {
    for (const [file, text] of [
      [join('modules', 'api-catalog', 'api-catalog.service.ts'), '@scalar/openapi-parser'],
      [join('modules', 'oauth', 'infrastructure', 'oidc-provider-loader.ts'), 'oidc-provider'],
    ]) {
      const calls = dynamicCodeCalls(readFileSync(join(SRC_ROOT, file), 'utf8'));
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.some((c) => c.includes(text))).toBe(true);
    }
  });

  it('allows Function( / new Function( / eval( only as the exact justified native-ESM bridges', () => {
    const offenders: string[] = [];
    for (const f of files.filter((x) => !x.startsWith(ADAPTER_DIR + sep))) {
      for (const snippet of dynamicCodeCalls(readFileSync(join(SRC_ROOT, f), 'utf8'))) {
        if (!isAllowedDynamicCall(f, snippet)) offenders.push(`${f}: ${snippet}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('has no SDK import outside src/modules/llm/infrastructure', () => {
    const offenders = files
      .filter((f) => !f.startsWith(ADAPTER_DIR + sep))
      .filter((f) => referencesSdk(readFileSync(join(SRC_ROOT, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
