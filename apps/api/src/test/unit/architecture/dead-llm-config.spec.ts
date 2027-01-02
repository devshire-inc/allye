import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * ALY-37 AC-20 / BR-11 / D-52 / D-53 (reflection, offline, deterministic).
 *
 * 1. Dead LLM configuration (DEEPSEEK_*, OPENAI_API_KEY, the EMBEDDING_MODEL
 *    env entry) never reappears in the AC-20 target files. The EMBEDDING_MODEL
 *    constant in embeddings.repository.ts is code, not config, and is kept.
 * 2. The deploy workflows pass the non-secret tuning variables of the new
 *    gateway through `vars.*`; since ALY-38.8 (D-60, superseding D-52 for these
 *    two names only) they forward OPENROUTER_API_KEY and
 *    OPENROUTER_USER_HASH_SALT from `secrets.*`, never `vars.*`, never through
 *    set_optional_variable, and fail the deploy only when a provider flag is
 *    `openrouter`. They never give MEMORY_SAVE_MERGED_DECISION a default
 *    (option A: unset keeps it off).
 * 3. Drift guard: every passed name is one the code really reads.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

const WORKFLOWS = [
  '../../.github/workflows/api-hml.yml',
  '../../.github/workflows/api-prod.yml',
];

const DEAD_CONFIG_TARGETS = [
  ...WORKFLOWS,
  'env.example',
  'env.development.example',
  'README.md',
];

/** Names whose appearance in the targets is a regression. */
const DEAD_PATTERNS: Array<[string, RegExp]> = [
  ['DEEPSEEK_*', /DEEPSEEK/i],
  ['OPENAI_API_KEY', /OPENAI_API_KEY/],
  // \b does not match inside OPENROUTER_EMBEDDING_MODEL (underscore is a word char).
  ['EMBEDDING_MODEL', /\bEMBEDDING_MODEL\b/],
];

export function findDeadNames(text: string): string[] {
  return DEAD_PATTERNS.filter(([, re]) => re.test(text)).map(([n]) => n);
}

/** Non-secret tuning variables the workflows must pass through `vars.*`. */
const NON_SECRET_PASSTHROUGH = [
  'LLM_CHAT_PROVIDER',
  'EMBEDDING_PROVIDER',
  'OPENROUTER_MODEL',
  'OPENROUTER_PROVIDER_ONLY',
  'OPENROUTER_FALLBACK_MODELS',
  'OPENROUTER_FALLBACKS_VERIFIED',
  'OPENROUTER_REASONING',
  'LLM_HOLD_BOUND_MS',
  'EMBEDDING_BOUND_MS',
  'EMBEDDING_BATCH_BOUND_MS',
  'EMBEDDING_V2_PREFLIP_BOUND_MS',
  'MEMORY_SAVE_DEADLINE_MS',
  'MEMORY_SAVE_DEADLINE_TOLERANCE_MS',
  'MEMORY_SAVE_MERGED_DECISION',
  'OPENROUTER_EMBEDDING_MODEL',
  'OPENROUTER_EMBEDDING_PROVIDER_ONLY',
  'OPENROUTER_EMBEDDING_TASK_TYPE_FIELD',
  'EMBEDDING_CANARY_FAILURES',
  'EMBEDDING_CANARY_INTERVAL_MS',
  'EMBEDDING_V2_PROVIDER',
  'OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY',
  // ALY-38.5 (AC-08): the active embedding version changes only through deploy config.
  'EMBEDDING_ACTIVE_VERSION',
  // ALY-48 (AC-09, D-112, D-114): the kb version pin and the kb global embeddings flag.
  'KB_EMBEDDING_VERSION',
  'KB_EMBEDDINGS_ENABLED',
  // ALY-225 (D-02): transactional mail sender and optional reply-to, read by MailService.
  'MAIL_FROM',
  'MAIL_REPLY_TO',
  // ALY-243: optional Discord invite link, read by gate.config.
  'DISCORD_INVITE_URL',
  // ALY-377: the page of the human check, read by the challenge service.
  'CHALLENGE_PAGE_URL',
  // ALY-377: opens sign-up, read by gate.config.
  'SIGNUP_OPEN',
  // ALY-377: counts or enforces the daily AI budget, read by llm.config.
  'AI_BUDGET_MODE',
  // ALY-380: team billing, read by config/billing.
  'BILLING_URL',
  'BILLING_ENTITLEMENT_PUBLIC_KEYS',
  'BILLING_READ_ONLY_ENFORCED',
];

/**
 * ALY-368 BR-09: limits against abuse are set on the Railway service only. As a variable of a public repository their
 * value would be in the log, and GitHub masks a short secret such as 8 everywhere, which shows it too.
 */
const LIMITS = [
  'OPENROUTER_MAX_PRICE_PROMPT',
  'OPENROUTER_MAX_PRICE_COMPLETION',
  'LLM_LIMITER_MAX_CONCURRENT',
  'LLM_LIMITER_MAX_QUEUE',
  'LLM_LIMITER_RETRY_AFTER_MS',
  'LLM_TENANT_MAX_SHARE',
  'ALPHA_WAVE_CAP',
  'SIGNUP_DAILY_MAX_PER_ADDRESS',
  'SIGNUP_DAILY_MAX_PER_NETWORK',
  'SIGNUP_DAILY_MAX_PER_DOMAIN',
  'SIGNUP_DAILY_MAX_TOTAL',
  'AI_BUDGET_DAILY_FREE',
  'AI_BUDGET_DAILY_FREE_NEW',
  'AI_BUDGET_DAILY_FREE_TOTAL',
  'AI_BUDGET_DAILY_PER_PERSON',
];

/**
 * Names that are always written to Railway (never through set_optional_variable):
 * an empty/unset GitHub variable resolves to the default, so deleting the
 * variable rolls the flag back (ALY-38.5). They are still passed
 * through vars.* and still part of NON_SECRET_PASSTHROUGH.
 */
const ALWAYS_SET: Record<string, string> = {
  EMBEDDING_ACTIVE_VERSION: 'embedding_active_version:-v1',
  // ALY-48: resolved in the step (override, else EMBEDDING_ACTIVE_VERSION, else v1).
  KB_EMBEDDING_VERSION: 'kb_embedding_version',
  // ALY-48: trimmed, validated, "true" when empty, so deleting the variable re-enables.
  KB_EMBEDDINGS_ENABLED: 'kb_embeddings_enabled',
};

/** Secrets forwarded from the GitHub environment secrets (D-60), not vars.*. */
const SECRET_PASSTHROUGH = ['OPENROUTER_API_KEY', 'OPENROUTER_USER_HASH_SALT'];

/**
 * ALY-225 (D-02): the Resend key of MailService, ALY-377: the secret of the human check, and ALY-380: the key that signs
 * the requests to the billing service. Each is a
 * secret mapped from secrets.* and sent with set_secret (stdin), only when non-empty. Kept apart from
 * SECRET_PASSTHROUGH, whose checks are OpenRouter-specific.
 */
const OPTIONAL_SECRET_PASSTHROUGH = ['RESEND_API_KEY', 'TURNSTILE_SECRET_KEY', 'BILLING_REQUEST_SIGNING_KEY'];

/**
 * ALY-200 (D-03): the edge proxy secret. The Railway variable is EDGE_PROXY_SECRET; the GitHub
 * environment secret is EDGE_PROXY_SECRET_HML / EDGE_PROXY_SECRET_PROD. Optional: set_secret only
 * when non-empty, never in the required loop. Kept apart from the other passthrough lists.
 */
const EDGE_SECRET_PASSTHROUGH = ['EDGE_PROXY_SECRET'];

/** Files whose quoted string literals are the names the code reads. */
const NAME_SOURCES = [
  'src/modules/llm/llm.config.ts',
  'src/modules/memories/domain/save-deadline.ts',
  'src/modules/memories/smart-memory.service.ts',
  'src/modules/kb/search/kb-embedding-config.ts',
  'src/common/mail/mail.service.ts',
  'src/access/gate/gate.config.ts',
  'src/access/challenge/challenge.service.ts',
  'src/config/billing.ts',
];

/** Drops block and line comments so a name in a comment is not a read. */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

/**
 * The name is read in a real call position: a quoted argument of a helper
 * (`optional(env, "NAME")`, `configService.get("NAME")`, `parseInteger(raw,
 * "NAME", ...)`, a multi-line argument list) after comments are stripped.
 */
export function isReadAsArgument(src: string, name: string): boolean {
  return new RegExp(`[(,]\\s*"${name}"\\s*[,)]`).test(stripComments(src));
}

/** Body of `set_optional_variable() { ... }`, or '' when it cannot be extracted. */
export function helperBody(step: string): string {
  const m = step.match(
    /set_optional_variable\(\) \{\n([\s\S]*?)\n\s*\}\n/,
  );
  return m ? m[1] : '';
}

/** Quoted call-position names (upper snake, at least one underscore). */
export function callPositionNames(src: string): string[] {
  const re = /[(,]\s*"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"\s*[,)]/g;
  return [
    ...new Set([...stripComments(src).matchAll(re)].map((m) => m[1])),
  ];
}

/**
 * Names found at call position in the gateway sources that are deliberately
 * NOT forwarded by the deploy workflows. Anything else read there must be in
 * NON_SECRET_PASSTHROUGH.
 */
const EXCLUDED_FROM_PASSTHROUGH: Record<string, string> = {
  LLM_CONFIG: 'Nest DI token, not an environment variable',
  HYBRID_SEARCH_ENABLED: 'pre-existing search setting, out of ALY-37.10 scope',
  HYBRID_SEARCH_RRF_K: 'pre-existing search setting, out of ALY-37.10 scope',
  HYBRID_SEARCH_WEIGHTS: 'pre-existing search setting, out of ALY-37.10 scope',
  RERANK_ENABLED: 'pre-existing rerank setting, out of ALY-37.10 scope',
  RERANK_CANDIDATE_POOL_SIZE: 'pre-existing rerank setting, out of ALY-37.10 scope',
  SAVE_SKIPPED_RELATIONS: 'log/reason literal, not an environment variable',
  SAVE_SKIPPED_RESOLVER: 'log/reason literal, not an environment variable',
  SAVE_SKIPPED_SECTOR: 'log/reason literal, not an environment variable',
  TEAM_HEADER_IGNORED: 'log/reason literal, not an environment variable',
  TEAM_SCOPE_DOWNGRADED: 'log/reason literal, not an environment variable',
};

/** Names a gateway source reads that the workflows neither forward nor exclude. */
export function unforwardedReads(src: string): string[] {
  return callPositionNames(src).filter(
    (n) =>
      !NON_SECRET_PASSTHROUGH.includes(n) &&
      !LIMITS.includes(n) &&
      !SECRET_PASSTHROUGH.includes(n) &&
      !OPTIONAL_SECRET_PASSTHROUGH.includes(n) &&
      !Object.prototype.hasOwnProperty.call(EXCLUDED_FROM_PASSTHROUGH, n),
  );
}

/** GEMINI_* names src/config/environments.ts reads today (D-53: kept). */
const GEMINI_NAMES = [
  'GEMINI_EMBEDDING_RPM',
  'GEMINI_EMBEDDING_RPD',
  'GEMINI_FLASH_RPM',
  'GEMINI_FLASH_RPD',
  'GEMINI_COOLDOWN_MS',
  'GEMINI_RATE_LIMITER_ENABLED',
];

export function readsEnv(src: string, name: string): boolean {
  return new RegExp(`process\\.env\\.${name}\\b`).test(stripComments(src));
}

/** The "Set Railway variables" step text, up to the next step. */
export function railwayStep(yml: string): string {
  const start = yml.indexOf('- name: Set Railway variables');
  if (start < 0) return '';
  const next = yml.indexOf('\n      - name:', start + 1);
  return next < 0 ? yml.slice(start) : yml.slice(start, next);
}

/** Names forwarded with `set_optional_variable NAME "$NAME"`. */
export function optionalPassed(step: string): string[] {
  return [...step.matchAll(/^\s*set_optional_variable\s+([A-Z0-9_]+)\s/gm)].map(
    (m) => m[1],
  );
}

describe('dead LLM configuration (AC-20, BR-11)', () => {
  it.each(DEAD_CONFIG_TARGETS)('%s has no DeepSeek, OPENAI_API_KEY or EMBEDDING_MODEL env entry', (rel) => {
    expect(findDeadNames(read(rel))).toEqual([]);
  });

  it('the detector is not vacuous', () => {
    expect(findDeadNames('DEEPSEEK_API_KEY \\')).toEqual(['DEEPSEEK_*']);
    expect(findDeadNames("'OPENAI_API_KEY'")).toEqual(['OPENAI_API_KEY']);
    expect(findDeadNames('EMBEDDING_MODEL="x"')).toEqual(['EMBEDDING_MODEL']);
    expect(findDeadNames('OPENROUTER_EMBEDDING_MODEL=""')).toEqual([]);
  });

  it('keeps the EMBEDDING_MODEL code constant (allowlisted, not config)', () => {
    expect(
      read('src/modules/embeddings/infrastructure/embeddings.repository.ts'),
    ).toMatch(/export const EMBEDDING_MODEL = /);
  });
});

describe('name-read detector', () => {
  it('accepts a real call-position read', () => {
    expect(isReadAsArgument('optional(env, "FOO_BAR");', 'FOO_BAR')).toBe(true);
    expect(isReadAsArgument('cfg.get("FOO_BAR")', 'FOO_BAR')).toBe(true);
    expect(isReadAsArgument('num(\n  env,\n  "FOO_BAR",\n  1,\n)', 'FOO_BAR')).toBe(true);
  });

  it('rejects a name that only appears in a comment or in prose', () => {
    expect(isReadAsArgument('// optional(env, "FOO_BAR")', 'FOO_BAR')).toBe(false);
    expect(isReadAsArgument('/* x(env, "FOO_BAR") */', 'FOO_BAR')).toBe(false);
    expect(isReadAsArgument(' * set "FOO_BAR" first', 'FOO_BAR')).toBe(false);
    expect(isReadAsArgument('throw new E("FOO_BAR must be set")', 'FOO_BAR')).toBe(false);
  });
});

describe('kept side of AC-20 (D-53)', () => {
  it('keeps the gemini-rate-limiter service file', () => {
    expect(() =>
      read('src/modules/gemini-rate-limiter/gemini-rate-limiter.service.ts'),
    ).not.toThrow();
  });

  it.each(GEMINI_NAMES)('src/config/environments.ts still reads %s', (name) => {
    expect(readsEnv(read('src/config/environments.ts'), name)).toBe(true);
  });

  it('the Gemini read detector is not vacuous', () => {
    const src = read('src/config/environments.ts').replace(
      /GEMINI_FLASH_RPM/g,
      'GEMINI_FLASH_RPM_X',
    );
    expect(readsEnv(src, 'GEMINI_FLASH_RPM')).toBe(false);
    expect(readsEnv('// process.env.GEMINI_FLASH_RPM', 'GEMINI_FLASH_RPM')).toBe(false);
  });
});

describe('converse passthrough guard (a read implies passthrough or a documented exclusion)', () => {
  it.each(NAME_SOURCES)('%s has no unforwarded, undocumented env read', (rel) => {
    expect(unforwardedReads(read(rel))).toEqual([]);
  });

  it('detects a new env read without passthrough', () => {
    const src = read('src/modules/llm/llm.config.ts') + '\noptional(env, "LLM_FAKE_NEW_KNOB");\n';
    expect(unforwardedReads(src)).toEqual(['LLM_FAKE_NEW_KNOB']);
    expect(unforwardedReads('// optional(env, "LLM_FAKE_NEW_KNOB")')).toEqual([]);
  });

  it('every exclusion is still read somewhere (no stale exclusions)', () => {
    const all = NAME_SOURCES.flatMap((r) => callPositionNames(read(r)));
    for (const name of Object.keys(EXCLUDED_FROM_PASSTHROUGH)) {
      expect(all).toContain(name);
    }
  });

  it('exclusions and the passthrough list are disjoint', () => {
    for (const n of NON_SECRET_PASSTHROUGH) {
      expect(EXCLUDED_FROM_PASSTHROUGH).not.toHaveProperty(n);
    }
  });
});

describe('env.example', () => {
  it.each(['EMBEDDING_ACTIVE_VERSION', 'KB_EMBEDDING_VERSION', 'KB_EMBEDDINGS_ENABLED'])('names %s', (name) => {
    expect(read('env.example')).toContain(`${name}=`);
  });
});

describe.each(WORKFLOWS)('%s gateway passthrough (D-52)', (rel) => {
  const yml = read(rel);
  const step = railwayStep(yml);

  it('has the Railway variables step', () => {
    expect(step).toContain('set_secret DATABASE_URL');
  });

  it.each([...LIMITS, 'RATE_LIMIT_MAX', 'AUTH_CODE_UNKNOWN_CHECKED_PER_HOUR'])('neither reads nor sets the limit %s', (name) => {
    const code = yml.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
    expect(code).not.toMatch(new RegExp(`\\b${name}\\b`));
  });

  it.each(NON_SECRET_PASSTHROUGH)('passes %s through vars.*, as a non-secret', (name) => {
    expect(step).toMatch(
      new RegExp(`^\\s+${name}: \\$\\{\\{ vars\\.${name} \\}\\}\\s*$`, 'm'),
    );
    if (ALWAYS_SET[name]) {
      expect(optionalPassed(step)).not.toContain(name);
      expect(step).toMatch(
        new RegExp(`^\\s+set_variable ${name} "\\$\\{${ALWAYS_SET[name]}\\}"\\s*$`, 'm'),
      );
    } else {
      expect(optionalPassed(step)).toContain(name);
    }
    expect(yml).not.toMatch(new RegExp(`secrets\\.${name}\\b`));
  });

  it('helper keeps the non-empty guard and a quoted set_variable (fail closed)', () => {
    const body = helperBody(step);
    expect(body).not.toBe('');
    expect(body).toContain('[ -n "${2:-}" ]');
    expect(body).toContain('set_variable "$1" "$2"');
  });

  it('still passes GOOGLE_AI_API_KEY as a secret (D-53)', () => {
    expect(step).toMatch(
      /^\s+GOOGLE_AI_API_KEY: \$\{\{ secrets\.GOOGLE_AI_API_KEY \}\}\s*$/m,
    );
    expect(step).toContain('set_secret GOOGLE_AI_API_KEY');
    expect(step).not.toMatch(/set_variable\s+GOOGLE_AI_API_KEY\b/);
  });

  it.each(SECRET_PASSTHROUGH)('forwards %s through secrets.* only (D-60)', (name) => {
    expect(step).toMatch(
      new RegExp(`^\\s+${name}: \\$\\{\\{ secrets\\.${name} \\}\\}\\s*$`, 'm'),
    );
    expect(step).toMatch(
      new RegExp(`railway variable set ${name} --stdin --service`),
    );
    expect(yml).not.toMatch(new RegExp(`vars\\.${name}\\b`));
    expect(optionalPassed(step)).not.toContain(name);
    expect(step).not.toMatch(new RegExp(`set_variable\\s+${name}\\b`));
  });

  it.each(OPTIONAL_SECRET_PASSTHROUGH)('forwards %s through secrets.* and set_secret only when non-empty', (name) => {
    expect(step).toMatch(
      new RegExp(`^\\s+${name}: \\$\\{\\{ secrets\\.${name} \\}\\}\\s*$`, 'm'),
    );
    expect(step).toContain(`if [ -n "$${name}" ]; then`);
    expect(step).toMatch(new RegExp(`^\\s+set_secret ${name}\\s*$`, 'm'));
    expect(yml).not.toMatch(new RegExp(`vars\\.${name}\\b`));
    expect(optionalPassed(step)).not.toContain(name);
    expect(step).not.toMatch(new RegExp(`set_variable\\s+${name}\\b`));
    const loop = step.slice(step.indexOf('for name in'), step.indexOf('\n          done'));
    expect(loop).not.toContain(name);
  });

  it.each(EDGE_SECRET_PASSTHROUGH)('forwards %s through its per-environment secret and set_secret only when non-empty (ALY-200)', (name) => {
    const suffix = rel.endsWith('api-hml.yml') ? 'HML' : 'PROD';
    expect(step).toMatch(
      new RegExp(`^ {10}${name}: \\$\\{\\{ secrets\\.${name}_${suffix} \\}\\}\\s*$`, 'm'),
    );
    expect(step).toContain(`if [ -n "$${name}" ]; then`);
    expect(step).toMatch(new RegExp(`^\\s+set_secret ${name}\\s*$`, 'm'));
    expect(yml).not.toMatch(new RegExp(`vars\\.${name}\\b`));
    expect(optionalPassed(step)).not.toContain(name);
    expect(step).not.toMatch(new RegExp(`set_variable\\s+${name}\\b`));
    const loop = step.slice(step.indexOf('for name in'), step.indexOf('\n          done'));
    expect(loop).not.toContain(name);
  });

  it('fails a missing OpenRouter secret only when a provider flag is openrouter', () => {
    for (const v of ['chat_provider', 'embedding_provider', 'embedding_v2_provider']) {
      expect(step).toContain(`"$${v}" = "openrouter"`);
    }
    const api = step.indexOf('Required GitHub secret is not configured: OPENROUTER_API_KEY');
    const salt = step.indexOf('Required GitHub secret is not configured: OPENROUTER_USER_HASH_SALT');
    expect(api).toBeGreaterThan(0);
    expect(salt).toBeGreaterThan(0);
    const loop = step.slice(step.indexOf('for name in'), step.indexOf('\n          done'));
    for (const name of SECRET_PASSTHROUGH) expect(loop).not.toContain(name);
  });

  it('forwards MEMORY_SAVE_MERGED_DECISION with no default (unset keeps it off)', () => {
    const lines = step
      .split('\n')
      .filter((l) => l.includes('MEMORY_SAVE_MERGED_DECISION'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).not.toMatch(/true/i);
      expect(l).not.toContain('||');
    }
    expect(step).not.toMatch(/set_variable\s+MEMORY_SAVE_MERGED_DECISION/);
  });

  it('forwards exactly the allowlisted names, and the code reads each one (drift guard)', () => {
    const passed = optionalPassed(step);
    const expected = NON_SECRET_PASSTHROUGH.filter((n) => !ALWAYS_SET[n]);
    expect([...passed].sort()).toEqual([...expected].sort());
    // The always-set names are exactly the declared ones and are written once each.
    for (const name of Object.keys(ALWAYS_SET)) {
      expect(step.match(new RegExp(`set_variable ${name} `, 'g'))).toHaveLength(1);
    }
    const sources = NAME_SOURCES.map(read).join('\n');
    for (const name of [...passed, ...Object.keys(ALWAYS_SET)]) {
      expect({ name, read: isReadAsArgument(sources, name) }).toEqual({
        name,
        read: true,
      });
    }
  });

  it('documents that an empty variable never unsets a value on Railway', () => {
    const idx = step.indexOf('set_optional_variable() {');
    expect(idx).toBeGreaterThan(0);
    const before = step.slice(Math.max(0, idx - 900), idx);
    expect(before).toMatch(/does not unset/);
  });
});
