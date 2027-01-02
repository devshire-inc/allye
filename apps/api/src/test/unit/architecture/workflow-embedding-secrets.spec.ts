import { spawnSync } from 'child_process';
import { generateKeyPairSync } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';

/**
 * ALY-38.8 / D-60 (reflection, offline, deterministic).
 *
 * The deploy workflows forward OPENROUTER_API_KEY and OPENROUTER_USER_HASH_SALT
 * from the GitHub environment secrets to the Railway service, and no other
 * provider key secret appears in them. hml and prod stay symmetric.
 *
 * ALY-192 D-08: the API token signing key API_JWT_PRIVATE_KEY (environment secret) and its
 * API_JWT_KID (environment variable) are required by an early check step and forwarded to
 * Railway (the PEM by stdin only).
 *
 * ALY-199 (AC-08, AC-19, BR-01, D-13, D-18, D-20): every rotated secret reaches Railway only on
 * the standard input of `railway variable set <NAME> --stdin`, each of its lines masked first and
 * never in a command argument; ENCRYPTION_KEY_PREVIOUS is mapped only in the Railway step and sent
 * only when non-empty; SUPABASE_JWT_SECRET_HML/_PROD are neither mapped nor required.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const HML = '../../.github/workflows/api-hml.yml';
const PROD = '../../.github/workflows/api-prod.yml';
const OPENROUTER_SECRETS = ['OPENROUTER_API_KEY', 'OPENROUTER_USER_HASH_SALT'];
const FLAGS = ['LLM_CHAT_PROVIDER', 'EMBEDDING_PROVIDER', 'EMBEDDING_V2_PROVIDER'];

/**
 * Every secret name each workflow may read.
 */
const ALLOWED_SECRETS: Record<string, string[]> = {
  [HML]: [
    'API_JWT_PRIVATE_KEY', 'BILLING_REQUEST_SIGNING_KEY', 'DATABASE_URL_HML', 'EDGE_PROXY_SECRET_HML', 'ENCRYPTION_KEY', 'ENCRYPTION_KEY_PREVIOUS', 'GOOGLE_AI_API_KEY',
    'MIGRATION_DATABASE_URL_HML', 'PASSKEY_RP_ID_HML', 'OAUTH_COOKIE_KEYS_HML', 'OAUTH_INTERNAL_RESOURCE_HML',
    'OAUTH_ISSUER_URL_HML', 'OAUTH_JWKS_HML', 'LIVE_REQUEST_NONCE_KEY_HML', 'VAPID_PRIVATE_KEY_HML', 'VAPID_PUBLIC_KEY_HML', 'VAPID_SUBJECT_HML', 'OAUTH_MCP_CLIENT_SECRET_HML',
    'OAUTH_MCP_RESOURCES_HML', 'RAILWAY_SERVICE_ID', 'RAILWAY_TOKEN_HML', 'RESEND_API_KEY', 'TURNSTILE_SECRET_KEY',
    'SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY', 'SUPABASE_ANON_KEY_HML',
    'SUPABASE_SERVICE_ROLE_KEY_HML', 'SUPABASE_URL_HML', 'WEB_ORIGIN_HML',
    ...OPENROUTER_SECRETS,
  ],
  [PROD]: [
    'API_JWT_PRIVATE_KEY', 'BILLING_REQUEST_SIGNING_KEY', 'DATABASE_URL_PROD', 'EDGE_PROXY_SECRET_PROD', 'ENCRYPTION_KEY', 'ENCRYPTION_KEY_PREVIOUS', 'GOOGLE_AI_API_KEY',
    'MIGRATION_DATABASE_URL_PROD', 'OAUTH_COOKIE_KEYS_PROD', 'OAUTH_JWKS_PROD', 'LIVE_REQUEST_NONCE_KEY_PROD', 'VAPID_PRIVATE_KEY_PROD', 'VAPID_PUBLIC_KEY_PROD', 'VAPID_SUBJECT_PROD',
    'OAUTH_MCP_CLIENT_SECRET_PROD', 'RAILWAY_SERVICE_ID', 'RAILWAY_TOKEN_PROD', 'RESEND_API_KEY', 'TURNSTILE_SECRET_KEY',
    'SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY', 'SUPABASE_ANON_KEY_PROD',
    'SUPABASE_SERVICE_ROLE_KEY_PROD', 'SUPABASE_URL_PROD',
    ...OPENROUTER_SECRETS,
  ],
};

/** A step line that mentions an OpenRouter secret or the local variable holding it. */
const SECRET_REF = /OPENROUTER_API_KEY|OPENROUTER_USER_HASH_SALT|openrouter_api_key|openrouter_salt/;

/** A line of the loop over the settings that must be in the environment (ALY-368): names only, never a value. */
const NAMES_ONLY = /^([A-Z][A-Z0-9_]* )+\\$/;

/** These have a check of their own in an earlier step. */
const OWN_CHECK = /^(API_JWT_|TRUST_PROXY_HOPS|SKILL_|(BILLING_URL|BILLING_ENTITLEMENT_PUBLIC_KEYS|BILLING_READ_ONLY_ENFORCED|BILLING_REQUEST_SIGNING_KEY)$)/;

/** Every such line must match exactly one of these shapes (allowlist). */
const ALLOWED_LINES: RegExp[] = [
  /^#/,
  NAMES_ONLY,
  /^OPENROUTER_(API_KEY|USER_HASH_SALT): \$\{\{ secrets\.OPENROUTER_(API_KEY|USER_HASH_SALT) \}\}$/,
  /^openrouter_(api_key|salt)="\$\(trim_value "\$OPENROUTER_(API_KEY|USER_HASH_SALT)"\)"$/,
  /^(if|elif) \[ (-z|-n) "\$openrouter_(api_key|salt)" \]; then$/,
  /^case "\$openrouter_(api_key|salt)" in$/,
  /^\*\[\[:space:\]\]\*\) echo "::error::[^$"]*"; exit 1 ;;$/,
  /^if \[ "\$\{#openrouter_salt\}" -lt 16 \]; then$/,
  /^echo "::add-mask::\$openrouter_(api_key|salt)"$/,
  /^printf '%s' "\$openrouter_(api_key|salt)" \| railway variable set OPENROUTER_(API_KEY|USER_HASH_SALT) --stdin --service "\$RAILWAY_SERVICE_ID" --skip-deploys$/,
  /^echo "::error::[^$"]*"$/,
];

const secretNames = (yml: string): string[] =>
  [...new Set([...yml.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].sort();

function railwayStep(yml: string): string {
  const start = yml.indexOf('- name: Set Railway variables');
  const next = yml.indexOf('\n      - name:', start + 1);
  return start < 0 ? '' : next < 0 ? yml.slice(start) : yml.slice(start, next);
}

describe.each([HML, PROD])('%s embedding/provider secrets (D-60)', (rel) => {
  const yml = read(rel);
  const step = railwayStep(yml);

  it('references exactly the HEAD secret names plus the two OpenRouter secrets', () => {
    expect(secretNames(yml)).toEqual([...ALLOWED_SECRETS[rel]].sort());
  });

  it('references no other provider key secret (OpenAI, DeepSeek, Anthropic)', () => {
    expect(yml).not.toMatch(/OPENAI|DEEPSEEK|ANTHROPIC/i);
    const providerish = secretNames(yml).filter((n) =>
      /OPENROUTER|_API_KEY$/.test(n),
    );
    // ALY-225 D-02: RESEND_API_KEY (transactional mail) is the one non-LLM *_API_KEY secret.
    expect(providerish).toEqual(['GOOGLE_AI_API_KEY', 'RESEND_API_KEY', ...OPENROUTER_SECRETS].sort());
  });

  it.each(OPENROUTER_SECRETS)('%s comes from secrets.* only, in the Railway step', (name) => {
    expect(step).toMatch(
      new RegExp(`^\\s+${name}: \\$\\{\\{ secrets\\.${name} \\}\\}\\s*$`, 'm'),
    );
    expect(yml).not.toMatch(new RegExp(`vars\\.${name}\\b`));
    expect(step).not.toMatch(new RegExp(`set_optional_variable\\s+${name}\\b`));
  });

  it.each(OPENROUTER_SECRETS)('forwards %s by stdin (like the skill PEM), masked first, only when present', (name) => {
    const local = name === 'OPENROUTER_API_KEY' ? 'openrouter_api_key' : 'openrouter_salt';
    const mask = step.indexOf(`echo "::add-mask::$${local}"`);
    const send = step.indexOf(
      `printf '%s' "$${local}" | railway variable set ${name} --stdin --service "$RAILWAY_SERVICE_ID" --skip-deploys`,
    );
    expect(mask).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(mask);
    expect(step).toContain(`if [ -n "$${local}" ]; then`);
    expect(step).not.toMatch(new RegExp(`set_variable\\s+${name}\\b`));
  });

  it('every line touching an OpenRouter secret matches the allowlist', () => {
    const touching = step
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => SECRET_REF.test(l));
    expect(touching.length).toBeGreaterThan(0);
    const offenders = touching.filter((l) => !ALLOWED_LINES.some((re) => re.test(l)));
    expect(offenders).toEqual([]);
  });

  it('the step never traces, dumps the environment or writes to GitHub outputs', () => {
    const script = step.slice(step.indexOf('        run: |\n'));
    expect(script).not.toMatch(/^\s*set\s+-[a-zA-Z]*x/m);
    expect(script).not.toMatch(/xtrace/);
    expect(script).not.toMatch(/\bprintenv\b/);
    expect(script).not.toMatch(/^\s*env\b/m);
    expect(script).not.toMatch(/\b(declare|export)\s+-p\b/);
    expect(script).not.toMatch(/GITHUB_(OUTPUT|ENV|STEP_SUMMARY)/);
  });

  it('validates the flags after trimming and fails only on openrouter + missing secret', () => {
    expect(step).toContain('chat_provider="$(trim_value "$LLM_CHAT_PROVIDER")"');
    expect(step).toContain('embedding_provider="$(trim_value "$EMBEDDING_PROVIDER")"');
    expect(step).toContain('embedding_v2_provider="$(trim_value "$EMBEDDING_V2_PROVIDER")"');
    const loop = step.slice(step.indexOf('for name in'), step.indexOf('\n          done'));
    for (const name of OPENROUTER_SECRETS) expect(loop).not.toContain(name);
  });
});

/** Executes the real "Set Railway variables" script with a stub `railway`. */
describe.each([HML, PROD])('%s step behavior (stubbed railway)', (rel) => {
  const step = railwayStep(read(rel));
  const runIdx = step.indexOf('        run: |\n');
  const script = step
    .slice(runIdx + '        run: |\n'.length)
    .split('\n')
    .map((l) => l.replace(/^ {10}/, ''))
    .join('\n');
  const envKeys = [...step.matchAll(/^ {10}([A-Z0-9_]+): \$\{\{/gm)].map((m) => m[1]);
  const required = [
    ...step.slice(step.indexOf('for name in'), step.indexOf('; do')).matchAll(/\b([A-Z][A-Z0-9_]+)\b/g),
  ].map((m) => m[1]).filter((n) => n !== 'name' && n !== 'in');

  const KEY = 'sk-or-v1-0123456789abcdefghij';
  const SALT = 'salt-0123456789ab';

  function run(over: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'wf-'));
    const log = join(dir, 'log');
    writeFileSync(join(dir, 'railway'), [
      '#!/bin/sh',
      'printf "ARGS:%s\\n" "$*" >> "$LOG"',
      'case "$*" in *--stdin*) printf "STDIN:%s\\n" "$(cat)" >> "$LOG";; esac',
      '',
    ].join('\n'), { mode: 0o755 });
    const env: Record<string, string> = { PATH: `${dir}:${process.env.PATH}`, LOG: log };
    for (const k of envKeys) env[k] = OWN_CHECK.test(k) ? '' : 'unset';
    for (const k of required) env[k] = 'x';
    Object.assign(env, over);
    const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8', input: '' });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    rmSync(dir, { recursive: true, force: true });
    const output = `${r.stdout}${r.stderr}`;
    const unmasked = output.split('\n').filter((l) => !l.startsWith('::add-mask::')).join('\n');
    return { status: r.status, output, unmasked, calls };
  }

  const both = { OPENROUTER_API_KEY: KEY, OPENROUTER_USER_HASH_SALT: SALT };

  it('no flag is openrouter and no secret: succeeds and sets neither', () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(r.calls).not.toMatch(/OPENROUTER_API_KEY|OPENROUTER_USER_HASH_SALT/);
  });

  it.each(['LLM_CHAT_PROVIDER', 'EMBEDDING_PROVIDER', 'EMBEDDING_V2_PROVIDER'])(
    '%s=openrouter without the key fails by name',
    (flag) => {
      const r = run({ [flag]: 'openrouter', OPENROUTER_USER_HASH_SALT: SALT });
      expect(r.status).toBe(1);
      expect(r.output).toContain('::error::');
      expect(r.output).toContain('OPENROUTER_API_KEY');
    },
  );

  it('v2 only: the key is enough, the salt is not required, key goes by stdin', () => {
    const r = run({ EMBEDDING_V2_PROVIDER: 'openrouter', OPENROUTER_API_KEY: KEY });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('ARGS:variable set OPENROUTER_API_KEY --stdin');
    expect(r.calls).toContain(`STDIN:${KEY}`);
    expect(r.calls).not.toContain('OPENROUTER_API_KEY=');
    expect(r.unmasked).not.toContain(KEY);
  });

  it('chat=openrouter without the salt fails', () => {
    const r = run({ LLM_CHAT_PROVIDER: 'openrouter', OPENROUTER_API_KEY: KEY });
    expect(r.status).toBe(1);
    expect(r.output).toContain('OPENROUTER_USER_HASH_SALT');
  });

  it('accepts " openrouter " (the app trims) and forwards both by stdin', () => {
    const r = run({ LLM_CHAT_PROVIDER: ' openrouter ', ...both });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('ARGS:variable set OPENROUTER_API_KEY --stdin');
    expect(r.calls).toContain('ARGS:variable set OPENROUTER_USER_HASH_SALT --stdin');
    expect(r.calls).toContain(`STDIN:${SALT}`);
    expect(r.unmasked).not.toContain(KEY);
    expect(r.unmasked).not.toContain(SALT);
  });

  it.each([
    ['LLM_CHAT_PROVIDER', 'OpenRouter'],
    ['LLM_CHAT_PROVIDER', 'none'],
    ['EMBEDDING_PROVIDER', 'open-router'],
    ['EMBEDDING_PROVIDER', 'none'],
    ['EMBEDDING_V2_PROVIDER', 'direct'],
    ['EMBEDDING_V2_PROVIDER', 'OPENROUTER'],
  ])('%s=%s fails early by name only', (flag, value) => {
    const r = run({ [flag]: value, ...both });
    expect(r.status).toBe(1);
    expect(r.output).toContain(`::error::${flag}`);
    expect(r.output).not.toContain(`${value}`);
  });

  it.each([
    ['EMBEDDING_V2_PROVIDER', 'none'],
    ['EMBEDDING_V2_PROVIDER', 'unset'],
    ['LLM_CHAT_PROVIDER', 'direct'],
    ['EMBEDDING_PROVIDER', 'direct'],
  ])('%s=%j is a valid value', (flag, value) => {
    expect(run({ [flag]: value }).status).toBe(0);
  });

  it('rejects a salt of 15 characters plus a trailing newline', () => {
    const r = run({
      LLM_CHAT_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: KEY,
      OPENROUTER_USER_HASH_SALT: `${SALT.slice(0, 15)}\n`,
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain('OPENROUTER_USER_HASH_SALT');
  });

  it('accepts 16 characters plus a trailing newline and forwards the trimmed value', () => {
    const r = run({
      LLM_CHAT_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: KEY,
      OPENROUTER_USER_HASH_SALT: `${SALT.slice(0, 16)}\n`,
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain(`STDIN:${SALT.slice(0, 16)}\n`.trimEnd());
  });

  it('rejects interior whitespace in the salt and in the key', () => {
    const a = run({ LLM_CHAT_PROVIDER: 'openrouter', OPENROUTER_API_KEY: KEY, OPENROUTER_USER_HASH_SALT: 'salt-0123456 789ab' });
    expect(a.status).toBe(1);
    const b = run({ LLM_CHAT_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or v1-0123456789abcdef', OPENROUTER_USER_HASH_SALT: SALT });
    expect(b.status).toBe(1);
  });

  const settings = envKeys.filter((k) => !required.includes(k) && !OWN_CHECK.test(k));

  it('has a check for every value that the required loop does not cover', () => {
    expect(settings).toEqual(expect.arrayContaining(['OPENROUTER_MODEL', 'EDGE_PROXY_SECRET', 'ENCRYPTION_KEY_PREVIOUS', 'DISCORD_INVITE_URL']));
  });

  // GitHub would take the value of the repository for it, which more accounts can write (ALY-368 BR-06).
  it.each(settings)('%s missing in the environment fails by name before any railway call; unset sends nothing', (name) => {
    for (const value of ['', ' \n ']) {
      const r = run({ [name]: value });
      expect(r.status).toBe(1);
      expect(r.output).toContain(`::error::${name} is not in the GitHub environment`);
      expect(r.calls).toBe('');
    }
  });

  it.each(required)('refuses the word unset for the required %s before any railway call', (name) => {
    for (const value of ['unset', ' unset\n']) {
      const r = run({ [name]: value });
      expect(r.status).toBe(1);
      expect(r.output).toContain(`::error::Required GitHub secret is not configured: ${name}`);
      expect(r.calls).toBe('');
    }
  });

  it('never sends the word unset', () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(r.calls).not.toContain('unset');
  });

  it('a whitespace-only key counts as missing when required', () => {
    const r = run({ EMBEDDING_PROVIDER: 'openrouter', OPENROUTER_API_KEY: ' \n ' });
    expect(r.status).toBe(1);
  });

  // ALY-48 (D-112, AC-09): kb pins its own version; it follows EMBEDDING_ACTIVE_VERSION by default.
  const kbVersion = (calls: string): string[] =>
    [...calls.matchAll(/ KB_EMBEDDING_VERSION=(\S*) /g)].map((m) => m[1]);

  it('KB_EMBEDDING_VERSION defaults to v1 when nothing is set, and is always written', () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(kbVersion(r.calls)).toEqual(['v1']);
  });

  it('KB_EMBEDDING_VERSION follows EMBEDDING_ACTIVE_VERSION when no override is set', () => {
    const r = run({ EMBEDDING_ACTIVE_VERSION: 'v2', EMBEDDING_V2_PROVIDER: 'openrouter', OPENROUTER_API_KEY: KEY });
    expect(r.status).toBe(0);
    expect(kbVersion(r.calls)).toEqual(['v2']);
  });

  it('the trimmed override wins over EMBEDDING_ACTIVE_VERSION', () => {
    const r = run({
      EMBEDDING_ACTIVE_VERSION: 'v2',
      EMBEDDING_V2_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: KEY,
      KB_EMBEDDING_VERSION: ' v1 ',
    });
    expect(r.status).toBe(0);
    expect(kbVersion(r.calls)).toEqual(['v1']);
  });

  it('KB_EMBEDDING_VERSION=v2 requires EMBEDDING_V2_PROVIDER=openrouter', () => {
    const r = run({ KB_EMBEDDING_VERSION: 'v2' });
    expect(r.status).toBe(1);
    expect(r.output).toContain('::error::KB_EMBEDDING_VERSION=v2 requires EMBEDDING_V2_PROVIDER=openrouter');
    expect(r.calls).not.toContain('KB_EMBEDDING_VERSION=');
  });

  it('an invalid KB_EMBEDDING_VERSION fails early by name only', () => {
    const r = run({ KB_EMBEDDING_VERSION: 'v9-bogus' });
    expect(r.status).toBe(1);
    expect(r.output).toContain('::error::KB_EMBEDDING_VERSION must be v1 or v2');
    expect(r.output).not.toContain('v9-bogus');
  });

  const kbEnabled = (calls: string): string[] =>
    [...calls.matchAll(/ KB_EMBEDDINGS_ENABLED=(\S*) /g)].map((m) => m[1]);

  it('forwards API_JWT_KID as a variable and API_JWT_PRIVATE_KEY on stdin only, and no longer sets SUPABASE_JWT_SECRET (D-08)', () => {
    const pem = 'FAKE-API-KEY-LINE-1\nFAKE-API-KEY-LINE-2';
    const r = run({ API_JWT_KID: 'test-api-kid', API_JWT_PRIVATE_KEY: pem });
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(/^ARGS:variable set .* API_JWT_KID=test-api-kid .*--service x --skip-deploys$/m);
    expect(r.calls).toContain(`ARGS:variable set API_JWT_PRIVATE_KEY --stdin --service x --skip-deploys\nSTDIN:${pem}\n`);
    expect(r.calls).not.toContain('API_JWT_PRIVATE_KEY=');
    expect(r.calls).not.toMatch(/SUPABASE_JWT_SECRET/);
    expect(r.output).not.toContain('FAKE-API-KEY-LINE');
  });

  it('KB_EMBEDDINGS_ENABLED is always written, "true" when it is unset', () => {
    expect(kbEnabled(run({}).calls)).toEqual(['true']);
    expect(kbEnabled(run({ KB_EMBEDDINGS_ENABLED: ' unset ' }).calls)).toEqual(['true']);
  });

  it.each([
    ['false', 'false'],
    [' FALSE ', 'false'],
    ['0', '0'],
    ['True', 'true'],
    ['1', '1'],
  ])('KB_EMBEDDINGS_ENABLED=%j is written trimmed as %j', (raw, written) => {
    const r = run({ KB_EMBEDDINGS_ENABLED: raw });
    expect(r.status).toBe(0);
    expect(kbEnabled(r.calls)).toEqual([written]);
  });

  it.each(['yes', 'off', 'disabled-x'])('KB_EMBEDDINGS_ENABLED=%j fails early by name only', (raw) => {
    const r = run({ KB_EMBEDDINGS_ENABLED: raw });
    expect(r.status).toBe(1);
    expect(r.output).toContain('::error::KB_EMBEDDINGS_ENABLED must be true, false, 1 or 0');
    expect(r.output).not.toContain(raw);
    expect(r.calls).not.toContain('KB_EMBEDDINGS_ENABLED=');
  });
});

/** The workflow's steps, each with its name and its text up to the next step. */
function steps(yml: string): Array<{ name: string; block: string }> {
  return yml.split(/\n(?=      - name: )/).slice(1).map((block) => ({ name: /- name: "?([^"\n]+)"?/.exec(block)?.[1] ?? '', block }));
}

describe.each([HML, PROD])('%s API token signing key (ALY-192 D-08)', (rel) => {
  const yml = read(rel);
  const list = steps(yml);
  const position = (prefix: string) => list.findIndex((s) => s.name.startsWith(prefix));
  const check = list[position('Check API token signing deploy settings')]?.block ?? '';
  const set = railwayStep(yml);
  const messages = [
    'Required GitHub environment variable is not configured: API_JWT_KID',
    'Required GitHub environment secret is not configured: API_JWT_PRIVATE_KEY',
  ];
  const STDIN_LINE = `printf '%s' "$API_JWT_PRIVATE_KEY" | railway variable set API_JWT_PRIVATE_KEY --stdin --service "$RAILWAY_SERVICE_ID" --skip-deploys`;

  it('checks both settings in its own step, right before the skill distribution check and every database step', () => {
    const index = position('Check API token signing deploy settings');
    expect(index).toBeGreaterThan(-1);
    expect(index).toBe(position('Check skill distribution deploy settings') - 1);
    expect(index).toBeLessThan(position('DB migrations: status'));
    expect(index).toBeLessThan(position('Set Railway variables'));
    expect(check).toMatch(/^\s+API_JWT_KID: \$\{\{ vars\.API_JWT_KID \}\}\s*$/m);
    expect(check).toMatch(/^\s+API_JWT_PRIVATE_KEY: \$\{\{ secrets\.API_JWT_PRIVATE_KEY \}\}\s*$/m);
    expect(check.match(/tr -d '\[:space:\]'/g)).toHaveLength(2);
    const lines = check.split('\n');
    const errors = lines.flatMap((line, i) => (line.trim().startsWith('echo "::error::') ? [i] : []));
    expect(errors.map((i) => lines[i].trim())).toEqual(messages.map((m) => `echo "::error::${m}"`));
    for (const i of errors) expect(lines[i + 1]?.trim()).toBe('exit 1');
    expect(check).not.toMatch(/^\s*if:/m);
    expect(check).not.toMatch(/continue-on-error/);
    expect(check.slice(check.indexOf('run: |'))).not.toContain('${{');
  });

  it('forwards the kid as a variable and the key on stdin before the skill lines, and no longer sets SUPABASE_JWT_SECRET', () => {
    expect(set).toMatch(/^\s+API_JWT_KID: \$\{\{ vars\.API_JWT_KID \}\}\s*$/m);
    expect(set).toMatch(/^\s+API_JWT_PRIVATE_KEY: \$\{\{ secrets\.API_JWT_PRIVATE_KEY \}\}\s*$/m);
    expect(set).toContain('set_variable API_JWT_KID "$API_JWT_KID"');
    expect(set).toContain(STDIN_LINE);
    expect(set.indexOf(STDIN_LINE)).toBeLessThan(set.indexOf('set_variable SKILL_DISTRIBUTION_EXECUTION_ISSUER'));
    expect(set.trimEnd().split('\n').pop()).toContain('railway variable set SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY --stdin');
    expect(set).not.toMatch(/set_(optional_)?variable\s+API_JWT_PRIVATE_KEY\b/);
    expect(set).not.toContain('API_JWT_PRIVATE_KEY=');
    expect(set).not.toMatch(/set_variable\s+SUPABASE_JWT_SECRET\b/);
    expect(set.slice(set.indexOf('run: |'))).not.toContain('${{');
  });

  it('neither maps nor requires SUPABASE_JWT_SECRET anywhere in the workflow (ALY-199 D-13)', () => {
    expect(yml.includes('SUPABASE_JWT_SECRET')).toBe(false);
  });

  it('takes the key from secrets.* and the kid from vars.* only, and never masks or echoes the key', () => {
    expect(yml).not.toMatch(/vars\.API_JWT_PRIVATE_KEY|secrets\.API_JWT_KID/);
    expect(yml.match(/secrets\.API_JWT_PRIVATE_KEY/g)).toHaveLength(2);
    const expanding = yml.split('\n').filter((l) => /\b(echo|printf)\b/.test(l) && /\$\{?API_JWT_PRIVATE_KEY\b/.test(l));
    expect(expanding).toHaveLength(2);
    for (const line of expanding) expect(line).toMatch(/\| (tr -d|railway variable set)/);
    expect(yml.split('\n').filter((l) => l.includes('add-mask') && l.includes('API_JWT'))).toEqual([]);
  });

  describe('check step script, executed', () => {
    const SENTINEL = 'FAKE-API-KEY-LINE-1\nFAKE-API-KEY-LINE-2';
    const lines = check.slice(check.indexOf('run: |')).split('\n').slice(1);
    const indent = /^ */.exec(lines.find((line) => line.trim() !== '') ?? '')?.[0].length ?? 0;
    const script = lines.map((line) => line.slice(indent)).join('\n');
    const good: Record<string, string> = { API_JWT_KID: 'allye-api-hml-20261022', API_JWT_PRIVATE_KEY: SENTINEL };
    const exec = (settings: Record<string, string>) =>
      spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ...settings }, encoding: 'utf8' });

    it('extracts a non-trivial script', () => {
      expect(script).toContain('set -euo pipefail');
    });

    it('passes silently when both are set', () => {
      const r = exec(good);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
    });

    const cases = (['API_JWT_KID', 'API_JWT_PRIVATE_KEY'] as const).flatMap((name, i) =>
      ([['unset', undefined], ['empty', ''], ['whitespace-only', '  \t\n ']] as const).map(([label, value]) => [name, label, value, messages[i]] as const));

    it.each(cases)('fails with only its own error when %s is %s', (name, _label, value, message) => {
      const settings = { ...good };
      if (value === undefined) delete settings[name];
      else settings[name] = value;
      const r = exec(settings);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe(`::error::${message}\n`);
      expect(r.stdout + r.stderr).not.toContain('FAKE-API-KEY-LINE');
    });
  });
});

describe.each([HML, PROD])('%s TRUST_PROXY_HOPS (ALY-192 D-11, AC-28)', (rel) => {
  const yml = read(rel);
  const list = steps(yml);
  const position = (prefix: string) => list.findIndex((s) => s.name.startsWith(prefix));
  const check = list[position('Check trust proxy deploy setting')]?.block ?? '';
  const set = railwayStep(yml);
  const message = 'Required GitHub environment variable is not configured: TRUST_PROXY_HOPS';

  it('requires the variable in its own step, before the API token check and every database step', () => {
    const index = position('Check trust proxy deploy setting');
    expect(index).toBeGreaterThan(-1);
    expect(index).toBe(position('Check API token signing deploy settings') - 1);
    expect(index).toBeLessThan(position('DB migrations: status'));
    expect(index).toBeLessThan(position('Set Railway variables'));
    expect(check).toMatch(/^\s+TRUST_PROXY_HOPS: \$\{\{ vars\.TRUST_PROXY_HOPS \}\}\s*$/m);
    expect(check.match(/tr -d '\[:space:\]'/g)).toHaveLength(1);
    const lines = check.split('\n');
    const errors = lines.flatMap((line, i) => (line.trim().startsWith('echo "::error::') ? [i] : []));
    expect(errors.map((i) => lines[i].trim())).toEqual([`echo "::error::${message}"`]);
    expect(lines[errors[0] + 1]?.trim()).toBe('exit 1');
    expect(check).not.toMatch(/^\s*if:/m);
    expect(check).not.toMatch(/continue-on-error/);
    expect(check.slice(check.indexOf('run: |'))).not.toContain('${{');
  });

  it('takes the variable from vars.* only and sets it on Railway with set_variable', () => {
    expect(yml).not.toMatch(/secrets\.TRUST_PROXY_HOPS/);
    expect(yml.match(/vars\.TRUST_PROXY_HOPS\b/g)).toHaveLength(2);
    expect(set).toMatch(/^\s+TRUST_PROXY_HOPS: \$\{\{ vars\.TRUST_PROXY_HOPS \}\}\s*$/m);
    expect(set.match(/^\s+set_variable TRUST_PROXY_HOPS "\$TRUST_PROXY_HOPS"\s*$/gm)).toHaveLength(1);
    expect(set).not.toMatch(/set_optional_variable\s+TRUST_PROXY_HOPS\b/);
    expect(set.slice(set.indexOf('for name in'), set.indexOf('; do'))).not.toContain('TRUST_PROXY_HOPS');
    expect(set.trimEnd().split('\n').pop()).toContain('railway variable set SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY --stdin');
  });

  describe('check step script, executed', () => {
    const lines = check.slice(check.indexOf('run: |')).split('\n').slice(1);
    const indent = /^ */.exec(lines.find((line) => line.trim() !== '') ?? '')?.[0].length ?? 0;
    const script = lines.map((line) => line.slice(indent)).join('\n');
    const exec = (settings: Record<string, string>) =>
      spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '', ...settings }, encoding: 'utf8' });

    it('extracts a non-trivial script', () => {
      expect(script).toContain('set -euo pipefail');
    });

    it.each(['0', '1', '2'])('passes silently when it is %j', (value) => {
      const r = exec({ TRUST_PROXY_HOPS: value });
      expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 0, stdout: '', stderr: '' });
    });

    it.each([['unset', undefined], ['empty', ''], ['whitespace-only', '  \t\n ']] as const)('fails by name when it is %s', (_label, value) => {
      const r = exec(value === undefined ? {} : { TRUST_PROXY_HOPS: value });
      expect(r.status).toBe(1);
      expect(r.stdout).toBe(`::error::${message}\n`);
    });
  });
});

/** ALY-199 (AC-08, AC-19, BR-01, D-13, D-18, D-20): rotated secrets go to Railway on stdin only. */
const ROTATED = [
  'DATABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'ENCRYPTION_KEY', 'GOOGLE_AI_API_KEY',
  'OAUTH_MCP_CLIENT_SECRET', 'OAUTH_JWKS', 'OAUTH_COOKIE_KEYS', 'OAUTH_DATABASE_URL',
];
const PREVIOUS = 'ENCRYPTION_KEY_PREVIOUS';
const SET_SECRET_HELPER = [
  'set_secret() {',
  'local value="${!1}" rest line',
  'rest="$value"',
  'while [ -n "$rest" ]; do',
  `line="\${rest%%$'\\n'*}"`,
  `if [ "$line" = "$rest" ]; then rest=""; else rest="\${rest#*$'\\n'}"; fi`,
  'if [ -n "$line" ]; then',
  'echo "::add-mask::$line"',
  'fi',
  'done',
  `printf '%s' "$value" | railway variable set "$1" --stdin --service "$RAILWAY_SERVICE_ID" --skip-deploys`,
  '}',
];
const PREVIOUS_LINES = [
  'ENCRYPTION_KEY_PREVIOUS="$(trim_value "${ENCRYPTION_KEY_PREVIOUS:-}")"',
  'if [ -n "$ENCRYPTION_KEY_PREVIOUS" ]; then',
  'set_secret ENCRYPTION_KEY_PREVIOUS',
  'fi',
];
const runScript = (step: string): string => step.slice(step.indexOf('        run: |\n'));
const codeLines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));

describe.each([HML, PROD])('%s rotated secrets on stdin (ALY-199 AC-08, AC-19)', (rel) => {
  const yml = read(rel);
  const step = railwayStep(yml);
  const script = runScript(step);
  const lines = codeLines(script);

  it('defines set_secret exactly as pinned: per-line mask, then the value on stdin only', () => {
    const start = lines.indexOf('set_secret() {');
    expect(start).toBeGreaterThan(-1);
    expect(lines.slice(start, start + SET_SECRET_HELPER.length)).toEqual(SET_SECRET_HELPER);
    expect(lines.filter((l) => l.startsWith('set_secret()'))).toHaveLength(1);
  });

  it.each(ROTATED)('maps %s from secrets.* and sends it with set_secret only, never as an argument', (name) => {
    expect(step).toMatch(new RegExp(`^ {10}${name}: \\$\\{\\{ secrets\\.[A-Z0-9_]+ \\}\\}\\s*$`, 'm'));
    expect(lines.filter((l) => l === `set_secret ${name}`)).toHaveLength(1);
    expect(script).not.toMatch(new RegExp(`set_(optional_)?variable\\s+${name}\\b`));
    expect(script).not.toMatch(new RegExp(`(^|[^A-Z_])${name}=`, 'm'));
  });

  it('keeps every rotated secret in the required loop', () => {
    const loop = step.slice(step.indexOf('for name in'), step.indexOf('; do'));
    for (const name of ROTATED) expect(loop).toMatch(new RegExp(`^\\s+${name}( \\\\|;)?$`, 'm'));
  });

  it('maps ENCRYPTION_KEY_PREVIOUS only in the Railway step, trims it and sends it only when non-empty', () => {
    expect(yml.match(/secrets\.ENCRYPTION_KEY_PREVIOUS\b/g)).toHaveLength(1);
    expect(step).toMatch(/^ {10}ENCRYPTION_KEY_PREVIOUS: \$\{\{ secrets\.ENCRYPTION_KEY_PREVIOUS \}\}\s*$/m);
    const elsewhere = steps(yml).filter((s) => !s.name.startsWith('Set Railway variables') && s.block.includes(PREVIOUS));
    expect(elsewhere.map((s) => s.name)).toEqual([]);
    expect(yml.slice(0, yml.indexOf('    steps:')).includes(PREVIOUS)).toBe(false);
    const at = lines.indexOf(PREVIOUS_LINES[0]);
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at, at + PREVIOUS_LINES.length)).toEqual(PREVIOUS_LINES);
    expect(lines.filter((l) => l.includes(PREVIOUS) && !NAMES_ONLY.test(l))).toEqual(PREVIOUS_LINES.filter((l) => l.includes(PREVIOUS)));
    expect(step.slice(step.indexOf('for name in'), step.indexOf('; do')).includes(PREVIOUS)).toBe(false);
  });

  it('every railway call is the one send of the plain variables, set_secret or a pinned stdin send', () => {
    const PLAIN_SEND = 'railway variable set "${plain_variables[@]}" --service "$RAILWAY_SERVICE_ID" --skip-deploys';
    expect(lines.filter((l) => l === PLAIN_SEND)).toHaveLength(1);
    // Only set_variable fills the list, so the set_variable rules above also cover the one send; no
    // set_variable may come after it, because its value would never reach Railway.
    expect(lines.filter((l) => l.includes('plain_variables') && l !== PLAIN_SEND)).toEqual([
      'plain_variables=()',
      'plain_variables+=("$1=$2")',
    ]);
    expect(lines.slice(lines.indexOf(PLAIN_SEND)).filter((l) => /\bset_(optional_)?variable\b/.test(l))).toEqual([]);
    const calls = lines.filter((l) => /\brailway\b/.test(l) && l !== PLAIN_SEND);
    for (const line of calls) {
      expect(line).toMatch(/^printf '%s' "\$[A-Za-z_]+" \| railway variable set "?[A-Z_$1]+"? --stdin --service "\$RAILWAY_SERVICE_ID" --skip-deploys$/);
    }
  });
});

/** Executes the real "Set Railway variables" script with a fake `railway` that records argv, stdin and order. */
describe.each([HML, PROD])('%s rotated secrets, executed (ALY-199 AC-08, AC-19, BR-01)', (rel) => {
  const step = railwayStep(read(rel));
  const script = step
    .slice(step.indexOf('        run: |\n') + '        run: |\n'.length)
    .split('\n')
    .map((l) => l.replace(/^ {10}/, ''))
    .join('\n');
  const envKeys = [...step.matchAll(/^ {10}([A-Z0-9_]+): \$\{\{/gm)].map((m) => m[1]);
  const required = [
    ...step.slice(step.indexOf('for name in'), step.indexOf('; do')).matchAll(/\b([A-Z][A-Z0-9_]+)\b/g),
  ].map((m) => m[1]);
  const SEP = '<<CALL>>';

  /** Throwaway values only (D-20); OAUTH_JWKS is multi-line to prove per-line masking. */
  const VALUES: Record<string, string> = Object.fromEntries(
    ROTATED.map((n) => [n, n === 'OAUTH_JWKS' ? `t-${n}-line-one-7c1e\nt-${n}-line-two-7c1e` : `t-${n}-throwaway-7c1e`]),
  );
  const PREV = 't-ENCRYPTION_KEY_PREVIOUS-throwaway-7c1e';

  type Call = { args: string[]; stdin: string | null };
  function run(over: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'wf-rot-'));
    const log = join(dir, 'log');
    writeFileSync(join(dir, 'railway'), [
      '#!/bin/sh',
      `{ printf '%s\\n' '${SEP}'; for a in "$@"; do printf 'ARG:%s\\n' "$a"; done`,
      `  case "$*" in *--stdin*) printf 'STDIN:'; cat; printf '\\n';; esac; } >> "$LOG"`,
      'printf "RAILWAY:%s\\n" "${3%%=*}"',
      '',
    ].join('\n'), { mode: 0o755 });
    const env: Record<string, string> = { PATH: `${dir}:${process.env.PATH}`, LOG: log };
    for (const k of envKeys) env[k] = OWN_CHECK.test(k) ? '' : 'unset';
    for (const k of required) env[k] = 'x';
    Object.assign(env, VALUES, over);
    const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8', input: '' });
    const raw = existsSync(log) ? readFileSync(log, 'utf8') : '';
    rmSync(dir, { recursive: true, force: true });
    const calls: Call[] = raw.split(`${SEP}\n`).slice(1).map((chunk) => {
      const at = chunk.indexOf('STDIN:');
      const head = at < 0 ? chunk : chunk.slice(0, at);
      return {
        args: head.split('\n').filter((l) => l.startsWith('ARG:')).map((l) => l.slice(4)),
        stdin: at < 0 ? null : chunk.slice(at + 6).replace(/\n$/, ''),
      };
    });
    const stdout = r.stdout.split('\n');
    return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout, calls };
  }
  const named = (calls: Call[], name: string) => calls.filter((c) => c.args[2] === name || c.args[2]?.startsWith(`${name}=`));
  /** Compared as a boolean so a failure never prints an argv that might hold a value. */
  const sameArgs = (call: Call, name: string): boolean =>
    JSON.stringify(call.args) === JSON.stringify(['variable', 'set', name, '--stdin', '--service', 'x', '--skip-deploys']);

  it('extracts the script and runs green with every value set', () => {
    expect(run({}).status).toBe(0);
  });

  it.each(ROTATED)('sends %s once, on stdin, with the exact stdin flags', (name) => {
    const { calls } = run({});
    const mine = named(calls, name);
    expect(mine.length).toBe(1);
    expect(sameArgs(mine[0], name)).toBe(true);
    expect(mine[0].stdin === VALUES[name]).toBe(true);
  });

  it('no railway call carries any secret value (or any line of one) in its argv', () => {
    const { calls } = run({ [PREVIOUS]: PREV });
    const secrets = [...Object.values(VALUES).flatMap((v) => v.split('\n')), PREV];
    const leaked = calls.some((c) => c.args.some((a) => secrets.some((v) => a.includes(v))));
    expect(leaked).toBe(false);
  });

  it.each([...ROTATED, PREVIOUS])('masks every line of %s before its send and prints it nowhere else', (name) => {
    const value = name === PREVIOUS ? PREV : VALUES[name];
    const { stdout, out } = run({ [PREVIOUS]: PREV });
    const send = stdout.indexOf(`RAILWAY:${name}`);
    expect(send).toBeGreaterThan(-1);
    for (const line of value.split('\n')) {
      const mask = stdout.indexOf(`::add-mask::${line}`);
      expect(mask > -1 && mask < send).toBe(true);
    }
    const unmasked = out.split('\n').filter((l) => !l.startsWith('::add-mask::'));
    expect(unmasked.some((l) => value.split('\n').some((v) => l.includes(v)))).toBe(false);
  });

  it.each(['unset', ' unset\n'])('an unset ENCRYPTION_KEY_PREVIOUS (%j) sends nothing for it and masks nothing for it', (value) => {
    const r = run({ [PREVIOUS]: value });
    expect(r.status).toBe(0);
    expect(named(r.calls, PREVIOUS).length).toBe(0);
    expect(r.stdout.includes(`RAILWAY:${PREVIOUS}`)).toBe(false);
  });

  it('a non-empty ENCRYPTION_KEY_PREVIOUS is trimmed and sent once on stdin, after ENCRYPTION_KEY', () => {
    const r = run({ [PREVIOUS]: ` ${PREV}\n` });
    expect(r.status).toBe(0);
    const mine = named(r.calls, PREVIOUS);
    expect(mine.length).toBe(1);
    expect(sameArgs(mine[0], PREVIOUS)).toBe(true);
    expect(mine[0].stdin === PREV).toBe(true);
    expect(r.stdout.indexOf(`RAILWAY:${PREVIOUS}`)).toBeGreaterThan(r.stdout.indexOf('RAILWAY:ENCRYPTION_KEY'));
  });

  it.each(ROTATED)('an empty %s fails by name only, before any railway call', (name) => {
    const r = run({ [name]: '', [PREVIOUS]: PREV });
    expect(r.status).toBe(1);
    expect(r.out.includes(`::error::Required GitHub secret is not configured: ${name}\n`)).toBe(true);
    expect(r.calls.length).toBe(0);
    const secrets = [...Object.values(VALUES).flatMap((v) => v.split('\n')), PREV];
    expect(secrets.some((v) => r.out.includes(v))).toBe(false);
  });
});

/** ALY-200 (AC-05, BR-03, D-03): EDGE_PROXY_SECRET is optional, comma-separated, masked per value, sent on stdin. */
describe.each([[HML, 'HML'], [PROD, 'PROD']])('%s EDGE_PROXY_SECRET, executed (ALY-200 AC-05)', (rel, suffix) => {
  const step = railwayStep(read(rel));
  const script = step
    .slice(step.indexOf('        run: |\n') + '        run: |\n'.length)
    .split('\n')
    .map((l) => l.replace(/^ {10}/, ''))
    .join('\n');
  const envKeys = [...step.matchAll(/^ {10}([A-Z0-9_]+): \$\{\{/gm)].map((m) => m[1]);
  const required = [
    ...step.slice(step.indexOf('for name in'), step.indexOf('; do')).matchAll(/\b([A-Z][A-Z0-9_]+)\b/g),
  ].map((m) => m[1]);
  const SEP = '<<CALL>>';
  const NAME = 'EDGE_PROXY_SECRET';
  const CONFIGURED = '::notice::EDGE_PROXY_SECRET: configured';
  const SKIPPED = '::notice::EDGE_PROXY_SECRET: skipped';
  /** Throwaway fakes, 32+ characters each. */
  const FIRST = 'fake-edge-first-0123456789abcdef0123456789abcdef';
  const SECOND = 'fake-edge-second-fedcba9876543210fedcba9876543210';

  function run(over: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'wf-edge-'));
    const log = join(dir, 'log');
    writeFileSync(join(dir, 'railway'), [
      '#!/bin/sh',
      `{ printf '%s\\n' '${SEP}'; for a in "$@"; do printf 'ARG:%s\\n' "$a"; done`,
      `  case "$*" in *--stdin*) printf 'STDIN:'; cat; printf '\\n';; esac; } >> "$LOG"`,
      'printf "RAILWAY:%s\\n" "${3%%=*}"',
      '',
    ].join('\n'), { mode: 0o755 });
    const env: Record<string, string> = { PATH: `${dir}:${process.env.PATH}`, LOG: log };
    for (const k of envKeys) env[k] = OWN_CHECK.test(k) ? '' : 'unset';
    for (const k of required) env[k] = 'x';
    Object.assign(env, over);
    const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8', input: '' });
    const raw = existsSync(log) ? readFileSync(log, 'utf8') : '';
    rmSync(dir, { recursive: true, force: true });
    const calls = raw.split(`${SEP}\n`).slice(1).map((chunk) => {
      const at = chunk.indexOf('STDIN:');
      const head = at < 0 ? chunk : chunk.slice(0, at);
      return {
        args: head.split('\n').filter((l) => l.startsWith('ARG:')).map((l) => l.slice(4)),
        stdin: at < 0 ? null : chunk.slice(at + 6).replace(/\n$/, ''),
      };
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout.split('\n'), calls };
  }
  const mine = (calls: ReturnType<typeof run>['calls']) => calls.filter((c) => c.args[2] === NAME);

  it('maps the per-environment secret, outside the required loop', () => {
    expect(step).toContain(`          ${NAME}: \${{ secrets.${NAME}_${suffix} }}\n`);
    const loop = step.slice(step.indexOf('for name in'), step.indexOf('; do'));
    expect(loop).not.toContain(NAME);
    expect(step).toContain(`echo "${CONFIGURED}"`);
    expect(step).toContain(`echo "${SKIPPED}"`);
  });

  it('sends the full comma-separated value once, on stdin only, with the exact flags', () => {
    const r = run({ [NAME]: `${FIRST},${SECOND}` });
    expect(r.status).toBe(0);
    const sent = mine(r.calls);
    expect(sent.length).toBe(1);
    expect(JSON.stringify(sent[0].args) === JSON.stringify(['variable', 'set', NAME, '--stdin', '--service', 'x', '--skip-deploys'])).toBe(true);
    expect(sent[0].stdin === `${FIRST},${SECOND}`).toBe(true);
    const leaked = r.calls.some((c) => c.args.some((a) => a.includes(FIRST) || a.includes(SECOND)));
    expect(leaked).toBe(false);
  });

  it('masks each comma-separated value before the send and prints neither elsewhere', () => {
    const r = run({ [NAME]: ` ${FIRST} , ${SECOND}\n` });
    expect(r.status).toBe(0);
    const send = r.stdout.indexOf(`RAILWAY:${NAME}`);
    expect(send).toBeGreaterThan(-1);
    for (const v of [FIRST, SECOND]) {
      const mask = r.stdout.indexOf(`::add-mask::${v}`);
      expect(mask > -1 && mask < send).toBe(true);
    }
    expect(r.stdout.includes(CONFIGURED)).toBe(true);
    const unmasked = r.out.split('\n').filter((l) => !l.startsWith('::add-mask::'));
    expect(unmasked.some((l) => l.includes(FIRST) || l.includes(SECOND))).toBe(false);
  });

  it('sends a single value (no rotation) and trims it', () => {
    const r = run({ [NAME]: `  ${FIRST}\n` });
    expect(r.status).toBe(0);
    const sent = mine(r.calls);
    expect(sent.length).toBe(1);
    expect(sent[0].stdin === FIRST).toBe(true);
    expect(r.stdout.includes(`::add-mask::${FIRST}`)).toBe(true);
  });

  it.each([['the default of this test', undefined], ['the word unset', 'unset']] as const)('%s sends nothing, prints skipped and the deploy continues', (_label, value) => {
    const r = run(value === undefined ? {} : { [NAME]: value });
    expect(r.status).toBe(0);
    expect(mine(r.calls).length).toBe(0);
    expect(r.stdout.includes(`RAILWAY:${NAME}`)).toBe(false);
    expect(r.stdout.includes(SKIPPED)).toBe(true);
    expect(r.stdout.includes(CONFIGURED)).toBe(false);
    expect(r.stdout.includes('RAILWAY:OAUTH_DATABASE_URL')).toBe(true);
  });

  it('the new block has no other railway mention and keeps the stdin shape', () => {
    const lines = codeLines(runScript(step));
    const at = lines.indexOf(`${NAME}="$(trim_value "\${${NAME}:-}")"`);
    expect(at).toBeGreaterThan(-1);
    const end = lines.indexOf(`echo "${SKIPPED}"`, at);
    expect(end).toBeGreaterThan(at);
    expect(lines.slice(at, end + 2).filter((l) => /railway/i.test(l))).toEqual([]);
    expect(lines.filter((l) => l.includes(NAME)).filter((l) => /--stdin/.test(l))).toEqual([]);
    expect(lines.filter((l) => l === `set_secret ${NAME}`)).toHaveLength(1);
    expect(lines.slice(end + 1, end + 2)).toEqual(['fi']);
  });
});

describe('deploy workflow symmetry for EDGE_PROXY_SECRET (ALY-200 AC-05)', () => {
  const block = (rel: string): string[] =>
    codeLines(runScript(railwayStep(read(rel)))).filter((l) => /EDGE_PROXY_SECRET|edge_|set_secret|add-mask|--stdin/.test(l));

  it('hml and prod carry identical EDGE_PROXY_SECRET handling', () => {
    expect(block(HML).length).toBeGreaterThan(5);
    expect(block(PROD)).toEqual(block(HML));
  });
});

describe('deploy workflow symmetry for rotated secrets (ALY-199 AC-08, AC-19)', () => {
  const norm = (rel: string): string[] =>
    codeLines(runScript(railwayStep(read(rel))))
      .filter((l) => /set_secret|add-mask|ENCRYPTION_KEY_PREVIOUS|--stdin/.test(l) || ROTATED.some((n) => l.includes(n)));
  const envLines = (rel: string): string[] =>
    railwayStep(read(rel)).split('\n')
      .filter((l) => [...ROTATED, PREVIOUS].some((n) => l.startsWith(`          ${n}: `)))
      .map((l) => l.trim().replace(/_(HML|PROD)\b/g, '_ENV'));

  it('hml and prod carry identical secret handling in the Railway step', () => {
    expect(norm(HML).length).toBeGreaterThan(ROTATED.length);
    expect(norm(PROD)).toEqual(norm(HML));
    expect(envLines(HML)).toHaveLength(ROTATED.length + 1);
    expect(envLines(PROD)).toEqual(envLines(HML));
  });
});

describe('deploy workflow symmetry (D-60)', () => {
  const norm = (rel: string): string[] => {
    const step = railwayStep(read(rel));
    return step
      .split('\n')
      .filter((l) => /OPENROUTER_API_KEY|OPENROUTER_USER_HASH_SALT/.test(l))
      .map((l) => l.trim().replace(/staging|production/g, 'ENV'));
  };

  it('hml and prod carry identical OpenRouter secret handling', () => {
    expect(norm(HML).length).toBeGreaterThan(0);
    expect(norm(PROD)).toEqual(norm(HML));
  });
});

/** ALY-380 (BR-09, D-142): all four billing settings or none; only these four names may be missing. */
describe.each([HML, PROD])('%s billing settings, executed (ALY-380)', (rel) => {
  const yml = read(rel);
  const list = steps(yml);
  const position = (prefix: string) => list.findIndex((s) => s.name.startsWith(prefix));
  const shell = (block: string): string => runScript(block).split('\n').slice(1).map((l) => l.replace(/^ {10}/, '')).join('\n');
  const check = list[position('Check billing deploy settings')]?.block ?? '';
  const NAMES = ['BILLING_URL', 'BILLING_ENTITLEMENT_PUBLIC_KEYS', 'BILLING_READ_ONLY_ENFORCED', 'BILLING_REQUEST_SIGNING_KEY'];

  const request = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const good: Record<string, string> = {
    BILLING_URL: 'https://billing.example.test',
    BILLING_ENTITLEMENT_PUBLIC_KEYS: JSON.stringify([{ kid: 'k1', generation: 1, x: generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x }]),
    BILLING_READ_ONLY_ENFORCED: 'false',
    BILLING_REQUEST_SIGNING_KEY: JSON.stringify({ ...request, kid: 'r1' }),
  };

  /** A folder like the one of the job: the build of the three files that the check loads. */
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'wf-billing-'));
    for (const file of ['config/billing', 'config/deployment', 'modules/oauth/oauth.config']) {
      const out = join(dir, 'dist', `${file}.js`);
      mkdirSync(dirname(out), { recursive: true });
      const options = { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 };
      writeFileSync(out, transpileModule(read(`src/${file}.ts`), { compilerOptions: options }).outputText);
    }
    writeFileSync(join(dir, 'railway'), [
      '#!/bin/sh',
      'printf "ARGS:%s\\n" "$*" >> "$LOG"',
      'case "$*" in *--stdin*) printf "STDIN:%s\\n" "$(cat)" >> "$LOG";; esac',
      '',
    ].join('\n'), { mode: 0o755 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const runCheck = (settings: Record<string, string>) => {
    const r = spawnSync('bash', ['-c', shell(check)], { cwd: dir, env: { PATH: process.env.PATH, ...settings }, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it('has its own check after the build and before the migrations, and the key comes only from secrets.*', () => {
    const at = position('Check billing deploy settings');
    expect(at).toBeGreaterThan(position('Build application'));
    expect(at).toBeLessThan(position('DB migrations: status'));
    expect(check).not.toMatch(/^\s*if:|continue-on-error/m);
    expect(runScript(check)).not.toContain('${{');
    for (const block of [check, railwayStep(yml)]) {
      for (const name of NAMES) {
        const from = name === 'BILLING_REQUEST_SIGNING_KEY' ? 'secrets' : 'vars';
        expect(block).toContain(`          ${name}: \${{ ${from}.${name} }}\n`);
      }
    }
    expect(yml).not.toMatch(/vars\.BILLING_REQUEST_SIGNING_KEY|secrets\.BILLING_(URL|ENTITLEMENT|READ)/);
  });

  it('passes with all four, and with none: the word unset is silent, a missing name warns', () => {
    expect(runCheck(good)).toEqual({ status: 0, out: '' });
    expect(runCheck(Object.fromEntries(NAMES.map((name) => [name, ' unset\n'])))).toEqual({ status: 0, out: '' });
    const missing = runCheck({});
    expect(missing.status).toBe(0);
    expect(missing.out.trim().split('\n')).toEqual(NAMES.map((name) => `::warning::${name} is not in the GitHub environment; it counts as unset`));
  });

  it.each(NAMES)('stops when only %s is unset or missing, and when its value is wrong, without showing a value', (name) => {
    for (const settings of [{ ...good, [name]: 'unset' }, { ...good, [name]: '' }, { ...good, [name]: 'sentinel-value' }]) {
      const r = runCheck(settings);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(new RegExp(`::error::.*${name}`));
      for (const value of [...Object.values(good).filter((v) => v.length > 8), 'sentinel-value', String(request.d)]) expect(r.out).not.toContain(value);
    }
  });

  const runSend = (settings: Record<string, string>) => {
    const step = railwayStep(yml);
    const log = join(dir, 'log');
    rmSync(log, { force: true });
    const env: Record<string, string> = { PATH: `${dir}:${process.env.PATH}`, LOG: log };
    for (const [, k] of step.matchAll(/^ {10}([A-Z0-9_]+): \$\{\{/gm)) env[k] = OWN_CHECK.test(k) ? '' : 'unset';
    for (const [k] of step.slice(step.indexOf('for name in'), step.indexOf('; do')).matchAll(/\b[A-Z][A-Z0-9_]+\b/g)) env[k] = 'x';
    const r = spawnSync('bash', ['-c', shell(step)], { env: { ...env, ...settings }, encoding: 'utf8', input: '' });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, 'utf8') };
  };

  it('sends the three variables together and the key on stdin only, masked first', () => {
    const r = runSend({ ...good, BILLING_URL: ` ${good.BILLING_URL}\n` });
    expect(r.status).toBe(0);
    for (const name of NAMES.slice(0, 3)) expect(r.calls).toContain(` ${name}=${good[name]} `);
    expect(r.calls).toContain(`ARGS:variable set BILLING_REQUEST_SIGNING_KEY --stdin --service x --skip-deploys\nSTDIN:${good.BILLING_REQUEST_SIGNING_KEY}\n`);
    expect(r.calls).not.toContain('BILLING_REQUEST_SIGNING_KEY=');
    expect(r.out).toContain(`::add-mask::${good.BILLING_REQUEST_SIGNING_KEY}`);
    expect(r.out.split('\n').filter((l) => !l.startsWith('::add-mask::')).join('\n')).not.toContain(String(request.d));
  });

  it.each([['missing', ''], ['unset', ' unset ']])('sends nothing of billing when all four are %s', (_label, value) => {
    const r = runSend(Object.fromEntries(NAMES.map((name) => [name, value])));
    expect(r.status).toBe(0);
    expect(r.calls).not.toContain('BILLING_');
  });
});
