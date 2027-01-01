import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

/** ALY-368: the API deploys from a public repository. */
type Step = { name: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; 'working-directory'?: string };
type Workflow = {
  on: { push: { branches: string[]; paths: string[] }; workflow_dispatch: unknown };
  permissions: unknown;
  jobs: { deploy: { environment: string; defaults: unknown; steps: Step[] } };
};
const ROOT = join(__dirname, '../../../../../..');
/** The version that bun.lock of the root gives a package of the root; the file is JSON with commas at the end of lists. */
const locked = (name: string) => new RegExp(`^ {4}"${name}": \\["${name}@([^"]+)"`, 'm').exec(readFileSync(join(ROOT, 'bun.lock'), 'utf8'))?.[1];
const text = (file: string) => readFileSync(join(ROOT, '.github/workflows', file), 'utf8');

/** Which of these files the pattern file (gitignore syntax) leaves, together with the .gitignore of the repository. */
function uploaded(files: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'wf-upload-'));
  try {
    for (const file of files) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), 'x');
    }
    // Railway reads both files; git reads them as one list here.
    writeFileSync(join(dir, 'patterns'), readFileSync(join(ROOT, '.gitignore'), 'utf8') + readFileSync(join(ROOT, '.railwayignore'), 'utf8'));
    const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    return git('ls-files', '--others', '--exclude-from=patterns').stdout.split('\n').filter(Boolean).sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** The paths that the Dockerfile copies from the build folder. */
const copied = () => readFileSync(join(ROOT, 'apps/api/Dockerfile'), 'utf8').split('\n')
  .filter((line) => /^(COPY|ADD) (?!--from=)/.test(line)).flatMap((line) => line.split(/\s+/).slice(1, -1));

describe('the image of the API (AC-06)', () => {
  const dockerfile = readFileSync(join(ROOT, 'apps/api/Dockerfile'), 'utf8');

  it('copies named paths that exist, takes no secret and does not run as root', () => {
    expect(copied().length).toBeGreaterThan(5);
    for (const file of copied()) {
      expect([file, /^[\w./-]+$/.test(file) && !/^\.?\/?$/.test(file) && existsSync(join(ROOT, file))]).toEqual([file, true]);
    }
    expect(dockerfile).not.toMatch(/^(ADD|ARG)\b|--mount=type=secret/m);
    expect(dockerfile.match(/^ENV .*$/gm)).toEqual(['ENV NODE_ENV=production']);
    const last = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(last).toMatch(/^USER node$/m);
    expect(last).toMatch(/^CMD \["node", "dist\/main"\]$/m);
    expect(last).toMatch(/^COPY apps\/api\/certs certs$/m);
  });

  it('pins every base image by digest, and every install is frozen', () => {
    const stages = [...dockerfile.matchAll(/^FROM \S+ AS (\S+)$/gm)].map(([, name]) => name);
    const images = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map(([, image]) => image).filter((image) => !stages.includes(image));
    expect(images.length).toBe(2);
    for (const image of images) expect(image).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    for (const [install] of dockerfile.matchAll(/bun install.*/g)) expect(install).toContain('--frozen-lockfile');
  });

  it('gets what the Dockerfile copies, and no test, key file or other app', () => {
    const files = [...new Set(copied())].map((file) => (/\.[a-z-]+$|\.node-version$/.test(file) ? file : `${file}/a.ts`));
    const refused = [
      '.env', 'apps/api/.env', 'apps/api/.env.local', 'apps/api/certs/a.pem', 'apps/api/src/a.key', 'apps/api/src/test/a.ts', 'apps/api/db/migrations/a/00.sql',
      'apps/api/scripts/a.ts', 'apps/web/src/a.ts', 'apps/mcp-py/main.py', '.github/workflows/a.yml', 'docs/a.md', 'node_modules/a/index.js', 'apps/api/node_modules/a/index.js',
    ];
    expect(uploaded([...files, 'apps/api/Dockerfile', '.dockerignore', ...refused])).toEqual([...files, 'apps/api/Dockerfile', '.dockerignore'].sort());
    // The upload of apps/mcp-py also reads the file of the root: a pattern for every app would empty it.
    expect(readFileSync(join(ROOT, '.railwayignore'), 'utf8')).not.toMatch(/^\/?(apps\/)?\*\*?\/\*/m);
    const ignored = readFileSync(join(ROOT, '.dockerignore'), 'utf8').split('\n').filter((line) => line && !line.startsWith('#'));
    expect(ignored[0]).toBe('*');
    const literal = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const allowed = ignored.filter((line) => line.startsWith('!')).map((line) => new RegExp(`^${line.slice(1).split('*').map(literal).join('[^/]+')}(/|$)`));
    for (const file of copied()) expect([file, allowed.some((pattern) => pattern.test(file))]).toEqual([file, true]);
    expect(ignored.slice(-5)).toEqual(['**/node_modules', '**/.env', '**/.env.*', '**/*.pem', '**/*.key']);
  });

  it('Railway builds it from the root and starts it with its own command', () => {
    const railway = readFileSync(join(ROOT, 'apps/api/.railway/railway.ts'), 'utf8');
    expect(railway).toContain('build: { builder: "DOCKERFILE", dockerfilePath: "apps/api/Dockerfile" }');
    expect(railway).not.toMatch(/^\s*(start|buildCommand)\s*:/m);
  });
});

describe.each([['api-hml.yml', 'hml', 'develop'], ['api-prod.yml', 'prod', 'main']])('%s', (file, environment, branch) => {
  const workflow = parse(text(file)) as Workflow;
  const { steps } = workflow.jobs.deploy;
  const step = (prefix: string) => steps.find((s) => s.name.startsWith(prefix)) as Step;

  it('starts by hand or by a push that changes the API, in its own environment (AC-03, AC-06)', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(workflow.on.push).toEqual({
      branches: [branch],
      paths: [
        'apps/api/**', '!apps/api/docs/**', '!apps/api/*.md',
        'package.json', 'bun.lock', 'bunfig.toml', '.node-version', 'tsconfig.base.json', '.dockerignore', '.railwayignore',
        `.github/workflows/${file}`,
      ],
    });
    expect(workflow.jobs.deploy.environment).toBe(environment);
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('installs only the tools of the root and the API, frozen and without a cache of another job', () => {
    expect(steps.filter((s) => /\b(npm|npx|bun install)\b/.test(s.run ?? '')).map((s) => s.run)).toEqual(['bun install --frozen-lockfile --filter allye-core --filter @allye-core/api']);
    expect(step('Setup Bun').with).toEqual({ 'bun-version-file': 'package.json', 'no-cache': true });
    expect(step('Setup Node').with).toEqual({ 'node-version-file': '.node-version' });
    expect(text(file)).not.toContain('actions/cache');
  });

  it('runs the migrations only through the output for a public log (BR-09)', () => {
    const migrations = steps.filter((s) => /migrate/.test(s.run ?? '')).map((s) => s.run);
    expect(migrations).toEqual([
      'node scripts/db/migrate-public.cjs status --phase all',
      'node scripts/db/migrate-public.cjs apply --phase pre',
      'node scripts/db/migrate-public.cjs apply --phase post',
    ]);
  });

  it.each([[0, 'finished'], [7, 'failed with exit status 7']])('uploads the root, limited by .railwayignore, and does not print the output of Railway (exit %d)', (code, message) => {
    const deploy = step('Deploy to Railway');
    const dir = mkdtempSync(join(tmpdir(), 'wf-up-'));
    try {
      writeFileSync(join(dir, 'railway'), `#!/bin/sh\necho "$*" > "$RUNNER_TEMP/args"\necho private-address\necho private-address >&2\nexit ${code}\n`, { mode: 0o755 });
      const r = spawnSync('bash', ['-c', deploy.run ?? ''], {
        env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, RAILWAY_SERVICE_ID: 'service' },
        encoding: 'utf8',
      });
      expect(r.status).toBe(code);
      expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('up . --path-as-root --service service --ci\n');
      expect(r.stdout).toContain(message);
      expect(r.stdout + r.stderr).not.toContain('private-address');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(deploy['working-directory']).toBe('${{ github.workspace }}');
  });

  it('uses the migration address of the environment, and DATABASE_URL only when it says so', () => {
    const E = environment.toUpperCase();
    const name = `secrets.MIGRATION_DATABASE_URL_${E}`;
    const check = step('Check the migration address');
    expect(check.env).toEqual({ STORED: `\${{ ${name} != '' }}` });
    expect(steps.indexOf(check)).toBeLessThan(steps.findIndex((s) => /migrate-public/.test(s.run ?? '')));
    const exit = (STORED: string) => spawnSync('bash', ['-c', check.run ?? ''], { env: { PATH: process.env.PATH, STORED } }).status;
    expect([exit('true'), exit('false'), exit('')]).toEqual([0, 1, 1]);
    for (const s of steps.filter((item) => /migrate-public/.test(item.run ?? ''))) {
      expect(s.env?.MIGRATION_DATABASE_URL).toBe(`\${{ ${name} != 'unset' && ${name} || secrets.DATABASE_URL_${E} }}`);
    }
  });

  it.each([
    ['Check trust proxy deploy setting', ['TRUST_PROXY_HOPS']],
    ['Check API token signing deploy settings', ['API_JWT_KID', 'API_JWT_PRIVATE_KEY']],
    ['Check skill distribution deploy settings', ['SKILL_DISTRIBUTION_EXECUTION_ISSUER', 'SKILL_DISTRIBUTION_EXECUTION_KID', 'SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY']],
  ])('%s: refuses an empty value and the word unset', (title, names) => {
    const check = step(title);
    expect(Object.keys(check.env ?? {}).sort()).toEqual([...names].sort());
    const run = (changes: Record<string, string>) => spawnSync('bash', ['-c', check.run ?? ''], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ...Object.fromEntries(names.map((name) => [name, 'x y\nz'])), ...changes },
    });
    expect(run({}).status).toBe(0);
    for (const name of names) {
      for (const value of ['', ' \n', 'unset', 'unset\n']) {
        const r = run({ [name]: value });
        expect([r.status, r.stdout.trim().split(': ').pop()]).toEqual([1, name]);
      }
    }
  });

  it('writes no address of a Supabase project in the file', () => {
    expect(text(file)).not.toMatch(/[a-z]{20}\.supabase\.co/);
  });
});

it('the Railway command comes from the lockfile with an exact version (AC-07)', () => {
  const { devDependencies } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  expect(devDependencies['@railway/cli']).toMatch(/^\d+\.\d+\.\d+$/);
  expect(locked('@railway/cli')).toBe(devDependencies['@railway/cli']);
});

describe.each(['api', 'mcp'].flatMap((part) => ['hml', 'prod'].map((e) => `${part}-${e}.yml`)))('%s: the Railway program (AC-07)', (file) => {
  const { steps } = (parse(text(file)) as Workflow).jobs.deploy;
  const install = steps.find((s) => s.name === 'Install Railway CLI') as Step;
  /** The file "railway" of the published archive: the digest belongs to one version. */
  const PUBLISHED: Record<string, string> = { '5.91.2': '033be923f1947a7774a557be6f22f88540b310c51419c572b6c02d04bd89e843' };

  it('pins the digest of the version in the lockfile', () => {
    expect(install.env).toEqual({ VERSION: locked('@railway/cli'), SHA256: PUBLISHED[install.env?.VERSION ?? ''] });
    expect(install.env?.SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('puts only a program with that digest on PATH, before any step has a key of Railway', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-cli-'));
    try {
      mkdirSync(join(dir, 'node_modules/@railway/cli/bin'), { recursive: true });
      mkdirSync(join(dir, 'node_modules/.bin'));
      writeFileSync(join(dir, 'node_modules/@railway/cli/bin/railway'), 'program');
      writeFileSync(join(dir, 'node_modules/.bin/railway'), '#!/bin/sh\n', { mode: 0o755 });
      const digest = createHash('sha256').update('program').digest('hex');
      const run = (SHA256: string) => spawnSync('bash', ['-c', install.run ?? ''], {
        cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: join(dir, 'temp'), GITHUB_PATH: join(dir, 'path'), VERSION: '1', SHA256 },
      });
      const other = run('0'.repeat(64));
      expect(other.status).toBe(1);
      expect(other.stdout).toContain('is not the published one');
      expect(existsSync(join(dir, 'path'))).toBe(false);
      expect(run(digest).status).toBe(0);
      expect(readFileSync(join(dir, 'path'), 'utf8')).toBe(`${join(dir, 'temp/railway-bin')}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const first = steps.findIndex((s) => /RAILWAY_TOKEN/.test(JSON.stringify(s)));
    expect(steps.indexOf(install)).toBeLessThan(first);
  });
});

it.each([['api-hml.yml', 'Check the web address setting'], ['mcp-hml.yml', 'Set Railway variables']])('%s: takes only https://host as the web address (ALY-368)', (file, name) => {
  const { steps } = (parse(text(file)) as Workflow).jobs.deploy;
  const check = steps.find((s) => s.name.startsWith(name)) as Step;
  expect(check.env?.WEB_ORIGIN).toBe('${{ secrets.WEB_ORIGIN_HML }}');
  expect(steps.indexOf(check)).toBeLessThan(steps.findIndex((s) => /migrate-public|railway up/.test(s.run ?? '')));
  const dir = mkdtempSync(join(tmpdir(), 'wf-origin-'));
  try {
    writeFileSync(join(dir, 'railway'), '#!/bin/sh\necho "$*" >> "$CALLS"\n', { mode: 0o755 });
    const calls = join(dir, 'calls');
    const others = Object.fromEntries(Object.keys(check.env ?? {}).map((key) => [key, 'x']));
    const run = (WEB_ORIGIN: string) => spawnSync('bash', ['-ec', check.run ?? ''], {
      encoding: 'utf8', env: { ...others, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, WEB_ORIGIN },
    });
    for (const value of [
      'https://web.example/', 'https://web.example/hq', 'http://web.example', 'web.example', 'https://', 'https://Web.example', 'https://web.example?x',
      'https://web.example,https://b.example', 'https://web.example\nhttps://b.example', 'https://web.example\n', ' https://web.example', 'https://u@web.example', '', 'unset',
    ]) {
      const r = run(value);
      expect([value, r.status]).toEqual([value, 1]);
      expect(r.stdout).toContain('::error::');
      if (value.length > 8) expect(r.stdout).not.toContain(value.trim());
    }
    expect(existsSync(calls)).toBe(false);
    const ok = run('https://web-1.example.dev');
    expect([ok.status, ok.stderr]).toEqual([0, '']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('has every command of the database maintenance (D-25)', () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'apps/api/package.json'), 'utf8'));
  expect(scripts).toMatchObject({
    'db:backfill-app-repo-normalized': 'ts-node scripts/backfill-app-repo-normalized.ts',
    'db:backfill-embeddings-v2': 'ts-node scripts/backfill-embeddings-v2.ts',
    'db:reencrypt-secrets': 'ts-node scripts/reencrypt-secrets.ts',
  });
  expect(existsSync(join(ROOT, 'apps/api/scripts/db/migrate.cjs'))).toBe(true);
});
