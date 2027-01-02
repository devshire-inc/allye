/**
 * The image of this server and the workflows that deploy it, in a repository with public logs. The client
 * secret goes to Railway masked and only on standard input (ALY-198). The steps run with a stand-in for
 * `railway` that writes down its arguments and its input.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadSettings } from '../src/config.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const workflow = (file: string): string => read(`.github/workflows/${file}`);

const STAGING = 'mcp-hml.yml';
const WORKFLOWS = [STAGING, 'mcp-prod.yml'];
const SECRET_NAME = 'ALLYE_MCP_CLIENT_SECRET';
const SECRET = 'throwaway-test-value-7f3c';
const SERVICE = 'fake-service-id';
/** Staging takes its public addresses from the GitHub environment. */
const ADDRESSES = {
  OAUTH_ISSUER_URL: 'https://api.staging.example/oauth/v2',
  OAUTH_INTERNAL_RESOURCE: 'https://api.staging.example/internal/mcp',
  MCP_RESOURCE: 'https://mcp.staging.example/mcp',
  WEB_ORIGIN: 'https://staging.example',
};
const MARKER = '::fake-railway-call::';

const base = mkdtempSync(join(tmpdir(), 'allye-mcp-deploy-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** The script of the step whose name starts with `name`. */
function script(text: string, name: string): string {
  const [, step] = text.split(`- name: ${name}`);
  const [, block] = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(`${step?.split('\n      - ')[0]}\n`) ?? [];
  if (!block) throw new Error(`no script in the step ${name}`);
  return block.replace(/^ {10}/gm, '');
}

interface Call {
  args: string[];
  input: string;
}

function run(file: string, step: string, changes: Record<string, string> = {}, exit = 0) {
  const folder = mkdtempSync(join(base, 'run-'));
  const railway = `#!/bin/bash
set -eu
n=$(ls "$FAKE_LOG" | grep -c args || true)
printf '%s\\0' "$@" > "$FAKE_LOG/$n.args"
: > "$FAKE_LOG/$n.input"
for arg in "$@"; do if [ "$arg" = --stdin ]; then cat > "$FAKE_LOG/$n.input"; fi; done
echo "${MARKER}$n"
echo "private-address" >&2
exit ${exit}
`;
  writeFileSync(join(folder, 'railway'), railway, { mode: 0o755 });
  const log = join(folder, 'log');
  mkdirSync(log);
  const result = spawnSync('bash', ['-c', script(workflow(file), step)], {
    cwd: folder,
    encoding: 'utf8',
    input: '',
    env: {
      PATH: `${folder}:/usr/bin:/bin`,
      FAKE_LOG: log,
      RUNNER_TEMP: folder,
      RAILWAY_TOKEN: 'fake-token',
      RAILWAY_SERVICE_ID: SERVICE,
      ALLYE_API_URL: 'http://api.internal:3001',
      [SECRET_NAME]: SECRET,
      ...ADDRESSES,
      ...changes,
    },
  });
  const calls: Call[] = readdirSync(log).filter((name) => name.endsWith('.args')).map((_, n) => ({
    args: readFileSync(join(log, `${n}.args`), 'utf8').split('\0').slice(0, -1),
    input: readFileSync(join(log, `${n}.input`), 'utf8'),
  }));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}
const setVariables = (file: string, changes?: Record<string, string>) => run(file, 'Set Railway variables', changes);
const notConfigured = (name: string): string => `::error::Required GitHub secret is not configured: ${name}`;

describe.each(WORKFLOWS)('%s', (file) => {
  // Each check compares a boolean, so a failure never prints the value.
  it('gives the secret to Railway only on standard input, after it is masked', () => {
    const { status, stdout, stderr, calls } = setVariables(file);
    expect(status).toBe(0);
    expect(calls.some(({ args }) => args.some((arg) => arg.includes(SECRET)))).toBe(false);

    const wanted = ['variable', 'set', SECRET_NAME, '--stdin', '--service', SERVICE, '--skip-deploys'];
    const index = calls.findIndex(({ args }) => args.join('\0') === wanted.join('\0'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(calls[index]?.input === SECRET).toBe(true);
    const others = calls.filter((_, n) => n !== index);
    expect(others.some(({ input }) => input.includes(SECRET))).toBe(false);
    expect(others.some(({ args }) => args.some((arg) => arg.includes(SECRET_NAME)))).toBe(false);

    const lines = stdout.split('\n');
    const mask = lines.indexOf(`::add-mask::${SECRET}`);
    expect(mask).toBeGreaterThanOrEqual(0);
    expect(mask).toBeLessThan(lines.indexOf(`${MARKER}${index}`));
    expect(lines.some((line, n) => n !== mask && line.includes(SECRET)) || stderr.includes(SECRET)).toBe(false);
  });

  it.each(['RAILWAY_TOKEN', 'RAILWAY_SERVICE_ID', 'ALLYE_API_URL', SECRET_NAME])(
    'stops before any call when %s is empty or the word unset, and names only the setting',
    (name) => {
      for (const value of ['', 'unset']) {
        const { status, stdout, stderr, calls } = setVariables(file, { [name]: value });
        expect([status, calls.length]).toEqual([1, 0]);
        expect(stdout).toContain(notConfigured(name));
        for (const hidden of [SECRET, 'fake-token', SERVICE]) expect((stdout + stderr).includes(hidden)).toBe(false);
      }
    },
  );

  it('sets what the server needs to start', () => {
    const { calls } = setVariables(file);
    const plain = calls.flatMap(({ args }) => args).filter((arg) => /^[A-Z_]+=/.test(arg));
    const env = Object.fromEntries(plain.map((arg) => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]));
    const settings = loadSettings({ ...env, [SECRET_NAME]: SECRET });
    expect([settings.http?.host, settings.http?.port, settings.stdio]).toEqual(['0.0.0.0', 3000, undefined]);
  });

  it('installs only the tools of the root, frozen and without a cache', () => {
    const text = workflow(file);
    expect(text.match(/bun install --.*/g)).toEqual(['bun install --frozen-lockfile --filter allye-core']);
    expect(text).toContain('node-version-file: .node-version');
    expect(text).toContain('no-cache: true');
    expect(text).not.toMatch(/^\s*cache:|actions\/cache/m);
  });
});

it('handles the secret the same way in both workflows', () => {
  const [staging, production] = WORKFLOWS.map((file) =>
    script(workflow(file), 'Set Railway variables').split('\n').map((line) => line.trim()).filter((line) => line.includes(SECRET_NAME)),
  );
  expect(staging?.length).toBeGreaterThan(0);
  expect(staging).toEqual(production);
});

it('takes the Railway command from the lockfile, with an exact version', () => {
  const version: string = JSON.parse(read('package.json')).devDependencies['@railway/cli'];
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(read('bun.lock')).toContain(`"@railway/cli": ["@railway/cli@${version}", `);
});

describe('staging', () => {
  it.each(Object.keys(ADDRESSES))('needs %s', (name) => {
    for (const value of ['', 'unset']) {
      const { status, stdout, calls } = setVariables(STAGING, { [name]: value });
      expect([status, calls.length]).toEqual([1, 0]);
      expect(stdout).toContain(notConfigured(name));
    }
  });

  it('gives its addresses to the service', () => {
    const sent = setVariables(STAGING).calls.flatMap(({ args }) => args);
    expect(sent).toEqual(expect.arrayContaining([
      'ALLYE_AUTH_SERVER_URL=https://api.staging.example/oauth/v2',
      'ALLYE_JWKS_URL=https://api.staging.example/oauth/v2/jwks',
      'ALLYE_MCP_RESOURCE=https://mcp.staging.example/mcp',
      'ALLYE_INTERNAL_RESOURCE=https://api.staging.example/internal/mcp',
      'ALLYE_ALLOWED_ORIGINS=["https://staging.example"]',
      'ALLYE_KB_BASE_URL=https://staging.example/hq',
    ]));
  });

  it('starts only by hand or by a push to develop that changes the image of this server', () => {
    const text = workflow(STAGING);
    expect(text).toContain('branches: ["develop"]');
    expect([...text.matchAll(/^ {6}- "(.*)"$/gm)].map(([, path]) => path)).toEqual([
      'apps/mcp/**', '!apps/mcp/docs/**', '!apps/mcp/*.md',
      'package.json', 'bun.lock', 'bunfig.toml', '.node-version', 'tsconfig.base.json', '.dockerignore', '.railwayignore',
      `.github/workflows/${STAGING}`,
    ]);
    expect(text).toContain('\n    environment: hml\n');
    expect(text).not.toMatch(/pull_request|vars\./);
  });

  it.each([[0, 'finished'], [7, 'failed with exit status 7']])('uploads the root and prints nothing of Railway (exit %d)', (exit, message) => {
    expect(workflow(STAGING)).toContain('working-directory: ${{ github.workspace }}');
    const { status, stdout, stderr, calls } = run(STAGING, 'Deploy to Railway', {}, exit);
    expect(status).toBe(exit);
    expect(calls.map(({ args }) => args)).toEqual([['up', '.', '--path-as-root', '--service', SERVICE, '--ci']]);
    expect(stdout).toContain(message);
    expect(stdout + stderr).not.toMatch(/private-address|fake-railway-call/);
  });
});

it('deploys production from the root, by hand or by a push to main that changes the image of this server', () => {
  const paths = (file: string): string[] =>
    [...workflow(file).matchAll(/^ {6}- "(.*)"$/gm)].map(([, path = '']) => path).filter((path) => !path.startsWith('.github/'));
  const text = workflow('mcp-prod.yml');
  expect(text).toContain('branches: ["main"]');
  expect(paths('mcp-prod.yml')).toEqual(paths(STAGING));
  expect(text).toContain('\n    environment: prod\n');
  expect(text.match(/railway up \S+/g)).toEqual(['railway up .']);
});

describe('the image', () => {
  const dockerfile = read('apps/mcp/Dockerfile');
  /** The paths that it copies from the build folder. */
  const copied = dockerfile.split('\n').filter((line) => /^(COPY|ADD) (?!--from=)/.test(line)).flatMap((line) => line.split(/\s+/).slice(1, -1));

  it('has base images pinned by digest, frozen installs without scripts, no secret and no root', () => {
    const stages = [...dockerfile.matchAll(/^FROM \S+ AS (\S+)$/gm)].map(([, name]) => name);
    const images = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map(([, image]) => image).filter((image) => !stages.includes(image));
    expect(images).toHaveLength(2);
    for (const image of images) expect(image).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    const installs = dockerfile.match(/bun install.*/g) ?? [];
    expect(installs).toHaveLength(2);
    for (const install of installs) expect(install).toMatch(/--frozen-lockfile .*--ignore-scripts/);
    expect(installs[1]).toContain('--production');
    expect(dockerfile).not.toMatch(/^(ADD|ARG)\b|--mount=type=secret/m);
    expect(dockerfile.match(/^ENV .*$/gm)).toEqual(['ENV NODE_ENV=production ALLYE_TRANSPORT_MODE=http ALLYE_HTTP_HOST=0.0.0.0 ALLYE_HTTP_PORT=3000']);
    const last = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(last).toMatch(/^USER node$/m);
    expect(last).toMatch(/^CMD \["node", "dist\/main\.js"\]$/m);
  });

  /** Which of these files a pattern file leaves. Both files hold only patterns that git reads in the same way. */
  function left(patterns: string, files: string[]): string[] {
    const folder = mkdtempSync(join(base, 'files-'));
    for (const file of files) {
      mkdirSync(dirname(join(folder, file)), { recursive: true });
      writeFileSync(join(folder, file), 'x');
    }
    writeFileSync(join(folder, 'patterns'), patterns);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: folder, encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    return git('ls-files', '--others', '--exclude-from=patterns').stdout.split('\n').filter((file) => file && file !== 'patterns').sort();
  }
  const files = [...new Set(copied)].map((path) => (/\.[a-z-]+$/.test(path) ? path : `${path}/a.ts`));
  const refused = [
    '.env', '.env.local', 'apps/mcp/.env', 'apps/mcp/src/.env', 'apps/mcp/src/a.pem', 'apps/mcp/src/tools/a.key', 'apps/mcp/test/a.test.ts', 'apps/mcp/test/fixtures/kb/contract.json', 'apps/mcp/contract/calls.json',
    'apps/mcp/dist/main.js', 'apps/mcp/node_modules/a/index.js', 'apps/mcp/.railway/railway.ts', 'apps/mcp-py/allye_mcp/a.py', 'apps/web/src/a.ts', 'docs/a.md', 'node_modules/a/index.js',
  ];

  it('gets every file that it copies, and no secret, test or other app, in the upload to Railway', () => {
    for (const path of copied) expect([path, existsSync(join(ROOT, path))]).toEqual([path, true]);
    const needed = [...files, 'apps/mcp/Dockerfile', '.dockerignore'];
    expect(left(read('.gitignore') + read('.railwayignore'), [...needed, ...refused])).toEqual(needed.sort());
  });

  it('gets the same in the build folder of Docker, whose list refuses everything else first', () => {
    const lines = read('.dockerignore').split('\n').filter((line) => line && !line.startsWith('#'));
    expect(lines[0]).toBe('*');
    expect(lines.slice(-5)).toEqual(['**/node_modules', '**/.env', '**/.env.*', '**/*.pem', '**/*.key']);
    // The last pattern that matches a file or a folder above it decides, as in Docker.
    const literal = (part: string): string => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
    const rules = lines.map((line) => {
      const pattern = line.replace(/^!/, '');
      const start = pattern.startsWith('**/') ? '^(?:.*/)?' : '^';
      return { lets: line.startsWith('!'), matches: new RegExp(`${start}${literal(pattern.replace(/^\*\*\//, ''))}(?:/|$)`) };
    });
    const seen = (file: string): boolean => rules.findLast(({ matches }) => matches.test(file))?.lets ?? true;
    expect(files.filter((file) => !seen(file))).toEqual([]);
    expect(refused.filter(seen)).toEqual([]);
  });

  it('is built by Railway from the root, with the limits of today and its own start command', () => {
    const railway = read('apps/mcp/.railway/railway.ts');
    expect(railway).toContain('build: { builder: "DOCKERFILE", dockerfilePath: "apps/mcp/Dockerfile" }');
    expect(railway).toContain('limitOverride: { containers: { cpu: 1, memoryBytes: 1000000000 } }');
    expect(railway).not.toMatch(/^\s*(start|buildCommand)\s*:/m);
  });
});
