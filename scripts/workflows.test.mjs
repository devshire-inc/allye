// The rules of every workflow, and what the web, desktop, check and audit workflows do, with stand-ins for wrangler, gh and
// the package registry. Needs the packages of the root and bun on PATH.
// Run: node --test scripts/workflows.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const read = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const all = Object.fromEntries(fs.readdirSync(path.join(root, '.github/workflows')).map(name => [name, read(name)]));
const web = read('web.yml');
const build = read('desktop-build.yml');
const publish = read('desktop-publish.yml');
const step = (job, prefix) => {
  const found = job.steps.find(({ name }) => name.startsWith(prefix));
  assert.ok(found, prefix);
  return found;
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-workflows-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
let count = 0;
/** Runs the script of a step like GitHub (it stops at the first error) in an empty folder; `files` are written there first (executable). */
function run({ run: script }, env = {}, files = {}) {
  const cwd = path.join(base, String(++count));
  fs.mkdirSync(cwd);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text, { mode: 0o755 });
  }
  const out = { GITHUB_ENV: path.join(cwd, 'env'), GITHUB_OUTPUT: path.join(cwd, 'output'), LOG: path.join(cwd, 'log') };
  const r = spawnSync('bash', ['-ec', script], { cwd, encoding: 'utf8', env: { PATH: `${cwd}/bin:${process.env.PATH}`, ...out, ...env } });
  const text = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return { status: r.status, out: r.stdout + r.stderr, env: text(out.GITHUB_ENV), output: text(out.GITHUB_OUTPUT), log: text(out.LOG) };
}

/** The value of an expression of web.yml for a branch: `A == B && X || Y`, alone or as the index of vars. */
function evaluate(expression, ref) {
  const match = /^\$\{\{ (vars\[)?github\.ref == '([^']+)' && '([^']+)' \|\| '([^']+)'\]? \}\}$/.exec(expression);
  assert.ok(match, expression);
  return ref === match[2] ? match[3] : match[4];
}
const DEVELOP = 'refs/heads/develop';
const MAIN = 'refs/heads/main';
const deploy = web.jobs.deploy;

/** Every job of every workflow, as [name, job, workflow]. */
const jobs = Object.entries(all).flatMap(([file, workflow]) => Object.entries(workflow.jobs).map(([name, job]) => [`${file} ${name}`, job, workflow]));
const uses = (job, action) => (job.steps ?? []).filter(item => item.uses?.startsWith(`${action}@`));

test('every workflow: no dangerous start, pinned actions, no kept credentials, and a write right only where it is listed', () => {
  // The jobs that may write, and what.
  const WRITES = { 'codeql.yml analyze': ['security-events'], 'desktop-publish.yml publish': ['contents'] };
  for (const [file, workflow] of Object.entries(all)) {
    const starts = typeof workflow.on === 'string' ? [workflow.on] : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on);
    assert.ok(!starts.some(start => ['pull_request_target', 'workflow_run'].includes(start)), file);
    assert.deepEqual(workflow.permissions, { contents: 'read' }, file);
  }
  for (const [name, job] of jobs) {
    const writes = typeof job.permissions === 'string' ? [job.permissions] : Object.entries(job.permissions ?? {}).filter(([, right]) => right === 'write').map(([right]) => right);
    assert.deepEqual(writes, WRITES[name] ?? [], name);
    if (job.uses) assert.match(job.uses, /^\.\/\.github\/workflows\//, name);
    for (const { uses: action } of job.steps ?? []) if (action) assert.match(action, /^[\w.-]+(\/[\w.-]+)+@[0-9a-f]{40}$/, name);
    for (const checkout of uses(job, 'actions/checkout')) assert.equal(checkout.with?.['persist-credentials'], false, name);
  }
});

test('every workflow: Node and Bun have the versions of the repository, and a job with an environment uses no cache', () => {
  for (const [name, job] of jobs) {
    // desktop-build.yml is called by the release, so it counts like a job with an environment.
    const strict = job.environment !== undefined || name.startsWith('desktop-');
    for (const setup of uses(job, 'oven-sh/setup-bun')) assert.deepEqual(setup.with, { 'bun-version-file': 'package.json', ...(strict && { 'no-cache': true }) }, name);
    for (const setup of uses(job, 'actions/setup-node')) assert.deepEqual(setup.with, { 'node-version-file': '.node-version' }, name);
    if (strict) assert.deepEqual(uses(job, 'actions/cache'), [], name);
    for (const { run: command = '' } of job.steps ?? []) {
      for (const [install] of command.matchAll(/\bbun install\b.*/g)) assert.match(install, /--frozen-lockfile/, name);
    }
  }
});

/** A secret or a variable of GitHub in a workflow: `secrets.X`, `secrets['X']`, or the whole list, as in `toJSON(secrets)`. */
const READS_SECRETS = /\b(?:secrets|vars)\s*[.[]|\$\{\{(?:(?!\}\}).)*\b(?:secrets|vars)\b/;

test('every way to read a secret is seen', () => {
  for (const text of ['${{ secrets.A }}', "${{ secrets['A'] }}", '${{ toJSON(secrets) }}', "${{ format('{0}', toJSON( secrets )) }}", "secrets.A != ''", '${{ vars.A }}']) assert.match(text, READS_SECRETS, text);
  for (const text of ['It uses no secrets', '${{ github.sha }} and secrets', '${{ needs.parts.outputs.parts }}']) assert.doesNotMatch(text, READS_SECRETS, text);
});

test('turbo: the cached results follow the lint setup, the lockfile and the desktop files that the web tests read', () => {
  const { status, stdout, stderr } = spawnSync(path.join(root, 'node_modules/.bin/turbo'), ['run', 'test', '--filter=@allye-core/web', '--dry=json'], { cwd: root, encoding: 'utf8', env: { ...process.env, TURBO_TELEMETRY_DISABLED: '1' }, maxBuffer: 1 << 28 });
  assert.equal(status, 0, stderr);
  const plan = JSON.parse(stdout.slice(stdout.indexOf('{')));
  for (const file of ['eslint.config.js', 'bun.lock', 'package.json', '.node-version']) assert.ok(file in plan.globalCacheInputs.files, file);
  const inputs = Object.keys(plan.tasks.find(({ taskId }) => taskId === '@allye-core/web#test').inputs);
  for (const file of ['package.json', 'src/main.tsx', '../desktop/src-electron/main.ts', '../desktop/electron-builder.yml']) assert.ok(inputs.includes(file), file);
});

test('a check of a pull request uses no secret, no environment and only runners of GitHub', () => {
  const checks = jobs.filter(([, , workflow]) => 'pull_request' in workflow.on);
  assert.ok(checks.length > 2);
  for (const [name, job, workflow] of checks) {
    assert.doesNotMatch(JSON.stringify([job, workflow.env ?? null]), READS_SECRETS, name);
    assert.equal(job.environment, undefined, name);
    assert.equal(job['runs-on'], 'ubuntu-latest', name);
  }
});

const checkWorkflow = read('check.yml');
test('check: starts for every pull request and every push to develop and main; only an older run of a pull request is cancelled', () => {
  assert.deepEqual(checkWorkflow.on, { pull_request: null, push: { branches: ['develop', 'main'] } });
  assert.deepEqual(checkWorkflow.concurrency, { group: 'check-${{ github.event.pull_request.number || github.sha }}', 'cancel-in-progress': "${{ github.event_name == 'pull_request' }}" });
});

test('check: the last job waits for all others and fails when one failed, was cancelled, or was skipped although its part changed', () => {
  const { check: last, ...others } = checkWorkflow.jobs;
  assert.deepEqual([last.if, [...last.needs].sort()], ['always()', Object.keys(others).sort()]);
  const [decide] = last.steps;
  const parts = { api: 'api', 'api-unit': 'api', 'api-integration': 'api', image: 'api', web: 'web', 'web-test': 'web', desktop: 'desktop', mcp: 'mcp', 'mcp-image': 'mcp' };
  for (const [name, part] of Object.entries(parts)) assert.equal(others[name].if, `contains(needs.parts.outputs.parts, ' ${part} ')`, name);
  assert.deepEqual(Object.keys(others).filter(name => !(name in parts)).sort(), ['parts', 'repository'], 'only these run always');
  /** The jobs of a run in which `changed` are the parts, with other results on top. */
  const result = (changed, results = {}) => run(decide, {
    NEEDS: JSON.stringify(Object.fromEntries(Object.keys(others).map(name => [name, {
      result: results[name] ?? (name in parts && !changed.includes(parts[name]) ? 'skipped' : 'success'),
      outputs: name === 'parts' && results.parts === undefined ? { parts: ` ${changed.join(' ')} ` } : {},
    }]))),
  });
  for (const changed of [['api', 'desktop', 'mcp', 'scripts', 'web'], ['web'], ['mcp-py'], []]) assert.equal(result(changed).status, 0, changed.join());
  for (const [changed, results] of [
    [['web'], { 'web-test': 'failure' }], [['web'], { web: 'cancelled' }], [['web'], { 'web-test': 'skipped' }], [['web'], { repository: 'skipped' }],
    [['api'], { image: 'skipped' }], [['mcp'], { mcp: 'skipped' }], [['mcp'], { 'mcp-image': 'failure' }], [['web'], { mcp: 'cancelled' }], [['web'], { api: 'failure' }], [[], { parts: 'failure' }], [[], { parts: 'cancelled', repository: 'success' }],
  ]) {
    const r = result(changed, results);
    assert.equal(r.status, 1, JSON.stringify([changed, results]));
    assert.ok(r.out.includes(`${Object.keys(results)[0]}: ${Object.values(results)[0]}`), r.out);
  }
});

test('check: the parts are those of the local check; a push checks everything', () => {
  const find = step(checkWorkflow.jobs.parts, 'Find the parts');
  const script = { 'scripts/check-push.sh': '#!/bin/sh\necho "$*" >> "$LOG"\nprintf "api\\nweb\\n"\n' };
  const request = run(find, { EVENT: 'pull_request' }, script);
  assert.deepEqual([request.status, request.output, request.log], [0, 'parts= api web  \n', 'parts HEAD^1\n']);
  assert.equal(run(find, { EVENT: 'push' }, script).output, 'parts= api desktop mcp scripts web \n');
});

test('check: lint, types, tests and build of each app, all scripts tests, and the image with files that must stay out', () => {
  const commands = names => names.flatMap(name => checkWorkflow.jobs[name].steps.map(item => item.run ?? '')).join('\n');
  for (const [names, wanted] of [
    [['api', 'api-unit', 'api-integration'], [/bun run lint$/m, /bun run typecheck$/m, /bun run build$/m, /bun run test:unit /, /bun run test:integration /]],
    [['web', 'web-test'], [/bun run lint$/m, /bun run typecheck$/m, /bun run build$/m, /bun run test /]],
    [['desktop'], [/bun run lint$/m, /bun run typecheck$/m, /bun run build$/m]],
    [['mcp'], [/^bun run lint$/m, /^bun run typecheck$/m, /^bun run test$/m, /^bun run build$/m]],
    [['mcp-image'], [/docker build --file apps\/mcp\/Dockerfile --tag allye-mcp /, /in \.env apps\/mcp\/\.env \S+ \S+\.pem \S+\.key;/, /docker run --detach --cpus 1 --memory 1g /]],
    [['repository'], [/^node scripts\/check-tools\.mjs --repository$/m, /^node --test scripts\/\*\.test\.mjs$/m]],
    [['image'], [/docker build --file apps\/api\/Dockerfile /, /\.env apps\/api\/\.env \S+\.pem \S+\.key;/, /node scripts\/check-image\.mjs /, /node scripts\/start-image\.mjs allye-api /]],
  ]) for (const pattern of wanted) assert.match(commands(names), pattern, names.join());
  for (const [name, job] of Object.entries(checkWorkflow.jobs)) if (job.strategy) assert.match(commands([name]), new RegExp(`--shard="\\$SHARD/${job.strategy.matrix.shard.length}"`), name);
});

test('check: the image of the MCP server holds only its packages and its compiled code, and its build sees no secret file', () => {
  const look = step(checkWorkflow.jobs['mcp-image'], 'Check the files');
  const packages = ['@hono/node-server', '@modelcontextprotocol/core', '@modelcontextprotocol/node', '@modelcontextprotocol/server', '@opentelemetry/api', 'hono', 'jose', 'zod'];
  const code = ['etc/ssl/certs/a.pem', 'usr/local/lib/node_modules/npm/package.json', 'app/', 'app/apps/', 'app/apps/mcp/', 'app/apps/mcp/package.json', 'app/apps/mcp/node_modules/', 'app/apps/mcp/dist/', 'app/apps/mcp/dist/tools/', 'app/apps/mcp/dist/tools/user-config.js', 'app/apps/mcp/dist/main.js'];
  const right = [...code, 'app/node_modules/@allye-core/mcp', 'app/node_modules/zod/v4/package.json', ...packages.map(name => `app/node_modules/${name}/package.json`)];
  const building = ['app/package.json', 'app/apps/mcp/src/main.ts', 'app/apps/mcp/dist/main.js', 'app/node_modules/vitest/package.json', 'app/node_modules/vitest/a.pem'];
  // The stand-in of docker names the container like the image, and "exports" the list of files that tar then prints.
  const tools = { 'bin/docker': '#!/bin/sh\ncase "$1" in create) echo "$2" ;; export) cat "$2.list" ;; esac\n', 'bin/tar': '#!/bin/sh\ncat\n' };
  const check = (image, build = building) => {
    const temp = fs.mkdtempSync(path.join(base, 'image-'));
    return run(look, { ...look.env, RUNNER_TEMP: temp }, { ...tools, 'allye-mcp.list': `${image.join('\n')}\n`, 'allye-mcp-build.list': `${build.join('\n')}\n` });
  };
  const ok = check(right);
  assert.deepEqual([ok.status, ok.out], [0, '']);
  for (const file of [
    'app/.env', 'app/apps/mcp/.env', 'app/apps/mcp/dist/.env', 'app/apps/mcp/dist/marker.pem', 'app/apps/mcp/src/main.ts', 'app/apps/mcp/test/a.test.ts', 'app/apps/mcp/contract/calls.json', 'app/apps/api/package.json', 'app/package.json', 'app/.git/config',
    'app/node_modules/typescript/package.json', 'app/node_modules/@types/node/package.json', 'app/node_modules/hono/node_modules/react/package.json',
  ]) {
    const r = check([...right, file]);
    assert.equal(r.status, 1, file);
    assert.ok(r.out.includes(/node_modules\/(?:.*\/node_modules\/)?(.+)\/package\.json$/.exec(file)?.[1] ?? file), `${file}: ${r.out}`);
  }
  for (const file of ['app/.env', 'app/apps/mcp/src/.env.local', 'app/apps/mcp/src/marker.pem', 'app/apps/mcp/src/marker.key']) {
    const r = check(right, [...building, file]);
    assert.equal(r.status, 1, file);
    assert.ok(r.out.includes(file), r.out);
  }
});

test('audit: every day, and it fails on a high or critical weakness only', async () => {
  assert.equal(all['audit.yml'].on.schedule.length, 1);
  assert.match(all['audit.yml'].on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
  const { run: command } = step(all['audit.yml'].jobs.audit, 'Look for');
  for (const [severity, expected] of [[null, 0], ['moderate', 0], ['high', 1], ['critical', 1]]) {
    const answer = severity ? { yaml: [{ id: 1, url: 'https://example.invalid/1', title: 'a weakness', severity, vulnerable_versions: '<99.0.0', cwe: [], cvss: { score: 1, vectorString: null } }] } : {};
    const registry = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => response.setHeader('content-type', 'application/json').end(JSON.stringify(answer)));
    });
    await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve));
    try {
      const child = spawn('bash', ['-ec', command], { cwd: root, env: { ...process.env, BUN_CONFIG_REGISTRY: `http://127.0.0.1:${registry.address().port}/` } });
      const status = await new Promise(resolve => child.on('close', resolve));
      assert.equal(status, expected, severity ?? 'none');
    } finally {
      registry.close();
    }
  }
});

test('code scanning: pull requests, develop and main, the TypeScript code and the workflows', () => {
  const { on, jobs: { analyze } } = all['codeql.yml'];
  assert.deepEqual([on.pull_request, on.push], [null, { branches: ['develop', 'main'] }]);
  assert.deepEqual(analyze.strategy.matrix.language, ['javascript-typescript', 'actions']);
});

test('updates: grouped, every month, to develop, for the packages, the actions and the images of the API and the MCP server', () => {
  const { updates } = yaml.load(fs.readFileSync(path.join(root, '.github/dependabot.yml'), 'utf8'));
  assert.deepEqual(updates.map(item => [item['package-ecosystem'], item.directory]), [['bun', '/'], ['github-actions', '/'], ['docker', '/apps/api'], ['docker', '/apps/mcp']]);
  for (const item of updates) {
    assert.deepEqual([item.schedule.interval, item['target-branch'], Object.values(item.groups)], ['monthly', 'develop', [{ patterns: ['*'] }]]);
  }
});

test('issues: a form for a bug and for an idea, and security weaknesses go to the private address of SECURITY.md', () => {
  const load = name => yaml.load(fs.readFileSync(path.join(root, '.github/ISSUE_TEMPLATE', name), 'utf8'));
  for (const name of ['bug.yml', 'idea.yml']) assert.ok(load(name).body.some(item => item.validations?.required), name);
  const { contact_links: [link] } = load('config.yml');
  assert.ok(fs.readFileSync(path.join(root, 'SECURITY.md'), 'utf8').includes(`<${link.url}>`));
});

test('web: starts for the web app only, and each branch has its own environment and project', () => {
  assert.deepEqual(web.on.push, { branches: ['develop', 'main'], paths: ['apps/web/**', 'package.json', 'bun.lock', 'bunfig.toml', '.node-version', 'tsconfig.base.json', 'turbo.json', '.github/workflows/web.yml'] });
  assert.equal(deploy.if, "${{ github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/main' }}");
  const { PROJECT } = step(deploy, 'Deploy to Cloudflare').env;
  assert.deepEqual([DEVELOP, MAIN].map(ref => evaluate(deploy.environment, ref)), ['hml', 'prod']);
  assert.equal(PROJECT, "${{ github.ref == 'refs/heads/main' && 'allye-app' || secrets.CLOUDFLARE_PAGES_PROJECT_HML }}");
});

test('web: Node is new enough for the locked wrangler', () => {
  const { version, engines } = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/wrangler/package.json'), 'utf8'));
  assert.equal(version, JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies.wrangler, 'the installed one is the locked one');
  const least = Number(/^>=(\d+)\./.exec(engines.node)[1]);
  const major = Number(fs.readFileSync(path.join(root, step(deploy, 'Setup Node').with['node-version-file']), 'utf8').split('.')[0]);
  assert.ok(major >= least, `Node ${major}, wrangler needs ${engines.node}`);
});

const settings = step(deploy, 'Read the settings');
const names = Object.keys(settings.env);
const full = Object.fromEntries(names.map(name => [name, `value of ${name}`]));

test('web: staging reads the ZETA_ names and production the plain ones, never one instead of the other', () => {
  for (const name of names.filter(item => item !== 'VITE_APP_NAME')) {
    assert.deepEqual([evaluate(settings.env[name], DEVELOP), evaluate(settings.env[name], MAIN)], [`ZETA_${name}`, name]);
  }
  assert.equal(settings.env.VITE_APP_NAME, '${{ vars.VITE_APP_NAME }}');
  // No later step reads a variable of GitHub past this check.
  for (const other of deploy.steps.filter(item => item !== settings)) assert.doesNotMatch(JSON.stringify(other), /\bvars\b/, other.name);
});

test('web: every setting must be there; unset stands for no value', () => {
  const ok = run(settings, { ...full, VITE_PWA_KILL: 'unset' });
  assert.equal(ok.status, 0, ok.out);
  assert.equal(ok.env, names.map(name => `${name}=${name === 'VITE_PWA_KILL' ? '' : full[name]}\n`).join(''));
  for (const name of names) {
    const missing = run(settings, { ...full, [name]: '' });
    assert.equal(missing.status, 1, name);
    assert.ok(missing.out.includes(`::error::${name} `), missing.out);
  }
  for (const name of ['VITE_API_URL', 'VITE_OAUTH_ISSUER_URL']) {
    const none = run(settings, { ...full, [name]: 'unset' });
    assert.equal(none.status, 1, name);
    assert.ok(none.out.includes(`::error::${name} `) && none.out.includes('needs a value'), none.out);
  }
  const two = run(settings, { ...full, VITE_API_URL: 'a\nPATH=/somewhere' });
  assert.equal(two.status, 1);
  assert.doesNotMatch(two.env, /somewhere/);
});

test('web: the build stops without the address of the API or of OAuth', () => {
  const bun = { 'bin/bun': '#!/bin/sh\necho "$*" >> "$LOG"\n' };
  assert.equal(run(step(deploy, 'Build'), { VITE_API_URL: 'x', VITE_OAUTH_ISSUER_URL: '' }, bun).log, '');
  assert.equal(run(step(deploy, 'Build'), { VITE_API_URL: '', VITE_OAUTH_ISSUER_URL: 'x' }, bun).log, '');
  assert.equal(run(step(deploy, 'Build'), { VITE_API_URL: 'x', VITE_OAUTH_ISSUER_URL: 'x' }, bun).log, 'run build:web\n');
});

test('web: deploys the built folder with the wrangler of the lockfile', () => {
  const target = step(deploy, 'Deploy to Cloudflare');
  const wrangler = code => ({ 'node_modules/.bin/wrangler': `#!/bin/sh\necho "$*" >> "$LOG"\nexit ${code}\n` });
  const env = { CLOUDFLARE_API_TOKEN: 'secret-token', CLOUDFLARE_ACCOUNT_ID: 'account', PROJECT: 'staging-project' };
  const ok = run(target, env, wrangler(0));
  assert.equal(ok.status, 0, ok.out);
  assert.equal(ok.log, 'pages deploy apps/web/dist --project-name=staging-project --commit-dirty=true\n');
  assert.equal(run(target, env, wrangler(3)).status, 3, 'a failed deploy fails the job');
  assert.match(run(target, env).out, /wrangler is not in bun\.lock/);
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'PROJECT']) {
    for (const value of ['', 'unset']) {
      const r = run(target, { ...env, [name]: value }, wrangler(0));
      assert.deepEqual([r.status, r.log], [1, ''], name);
      assert.ok(r.out.includes(name) && !r.out.includes('secret-token'));
    }
  }
});

const verify = step(publish.jobs.verify, 'Check the tag');
const SHA = 'c'.repeat(40);
const LAST = 'd'.repeat(40);
/** Like gh with --jq for the four addresses that the step reads: the real filter runs through a small jq in node. */
function gh({ position = 'behind', checks = [['CI', 'success', 1]] } = {}) {
  const answers = {
    'git/ref/heads/main': LAST,
    [`compare/${LAST}...${SHA}`]: position,
    'actions/runs/77': '9',
    [`commits/${SHA}/check-runs?filter=latest&per_page=100`]: checks.filter(([, , suite]) => suite !== 9).map(([, conclusion]) => conclusion ?? 'running').join('\n'),
  };
  return {
    'bin/gh': `#!${process.execPath}
const args = process.argv.slice(2);
const address = args.find(arg => arg.startsWith('repos/o/r/')).slice('repos/o/r/'.length);
const answers = ${JSON.stringify(answers)};
if (!(address in answers)) { console.error('unexpected ' + address); process.exit(1); }
// The checks of the own run are left out by the filter: it must name the suite of this run.
if (address.includes('check-runs') && !args.at(-1).includes('select(.check_suite.id != 9)')) process.exit(1);
console.log(answers[address]);
`,
  };
}
const check = (state, TAG = 'v1.2.3') => run(verify, { TAG, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: SHA, GITHUB_RUN_ID: '77' }, gh(state));

test('desktop: a release needs a version tag on a commit of main with green checks', () => {
  for (const state of [{}, { position: 'identical' }, { checks: [['a', 'success', 1], ['b', 'skipped', 1], ['c', 'neutral', 2], ['own', null, 9]] }]) {
    const r = check(state);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.output, 'version=1.2.3\n');
  }
  for (const [state, why] of [
    [{ position: 'ahead' }, /not on main/], [{ position: 'diverged' }, /not on main/],
    [{ checks: [] }, /no green check/], [{ checks: [['own', 'success', 9]] }, /no green check/], [{ checks: [['a', 'skipped', 1]] }, /no green check/],
    [{ checks: [['a', 'success', 1], ['b', 'failure', 1]] }, /failed or still runs/], [{ checks: [['a', 'success', 1], ['b', null, 1]] }, /failed or still runs/],
    [{ checks: [['a', 'success', 1], ['b', 'cancelled', 1]] }, /failed or still runs/],
  ]) {
    const r = check(state);
    assert.deepEqual([r.status, r.output], [1, ''], JSON.stringify(state));
    assert.match(r.out, why);
  }
  for (const tag of ['v1.2', 'v1.2.3-beta', '1.2.3', 'v1.2.3;id', 'version']) assert.equal(check({}, tag).status, 1, tag);
});

test('desktop: only the publishing job may write, after the approval, and it runs no code of the repository', () => {
  assert.deepEqual(publish.on, { push: { tags: ['v*'] } });
  const { verify: first, build: second, publish: last } = publish.jobs;
  assert.deepEqual([second.needs, last.needs, last.environment], ['verify', 'build', 'release']);
  assert.deepEqual([publish.permissions, build.permissions, last.permissions], [{ contents: 'read' }, { contents: 'read' }, { contents: 'write' }]);
  assert.ok(!Object.values(first.permissions).includes('write') && second.permissions === undefined);
  assert.deepEqual(last.steps.map(({ uses }) => uses?.split('@')[0]), ['actions/download-artifact', undefined]);
  assert.doesNotMatch(JSON.stringify(build) + JSON.stringify(publish), /actions\/cache|secrets\./);
});

test('desktop: makes a draft release with the notes of the merged pull requests, only with the update files of the three systems', () => {
  const release = step(publish.jobs.publish, 'Publish the release');
  const tool = (failOn = 'never') => ({ 'bin/gh': `#!/bin/sh\necho "$*" >> "$LOG"\ncase "$*" in *${failOn}*) exit 1 ;; esac\n` });
  const files = Object.fromEntries(['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'Allye-1.2.3-win.exe'].map(name => [`files/${name}`, 'x']));
  const ok = run(release, { TAG: 'v1.2.3' }, { ...tool(), ...files });
  assert.equal(ok.status, 0, ok.out);
  assert.deepEqual(ok.log.trim().split('\n'), [
    'release create v1.2.3 files/Allye-1.2.3-win.exe files/latest-linux.yml files/latest-mac.yml files/latest.yml --verify-tag --draft --title Allye v1.2.3 --generate-notes',
  ]);
  const existing = run(release, { TAG: 'v1.2.3' }, { ...tool('create'), ...files });
  assert.equal(existing.status, 1);
  assert.doesNotMatch(existing.log, /edit|delete/, 'a release that exists is not touched');
  for (const name of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml']) {
    const { [`files/${name}`]: _, ...rest } = files;
    const r = run(release, { TAG: 'v1.2.3' }, { ...tool(), ...rest });
    assert.deepEqual([r.status, r.log], [1, ''], name);
  }
});

test('desktop: Bun installs from the lockfile, no npm runs, Node runs the tools, and Linux starts the packed app', () => {
  const { steps } = build.jobs.build;
  const commands = steps.map(({ run: command }) => command ?? '').join('\n');
  assert.match(commands, /^bun install --frozen-lockfile$/m);
  assert.doesNotMatch(commands, /\bnpm\b|\bnpx\b|\bbunx\b|--bun\b/);
  assert.equal(step(build.jobs.build, 'Setup Node').with['node-version-file'], '.node-version');
  assert.equal(step(build.jobs.build, 'Setup Bun').with['no-cache'], true);
  // One script compiles the app here, in `build` and in `pack`.
  assert.equal(step(build.jobs.build, 'Compile').run, 'bun run compile');
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8'));
  for (const name of ['build', 'pack']) assert.match(scripts[name], /^bun run compile && electron-builder /, name);
  assert.doesNotMatch(JSON.stringify(scripts), /\bnpm\b|--bun\b/);
  const start = step(build.jobs.build, 'Start the packed app');
  assert.equal(start.if, "matrix.platform == 'linux'");
  assert.match(start.run, /xvfb-run .*node scripts\/check-start\.js dist-electron\/linux-unpacked --no-sandbox$/m);
  assert.ok(steps.indexOf(start) > steps.indexOf(step(build.jobs.build, 'Build Electron package')));
  // The sandbox is off only in this check: the app itself never asks for it.
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'apps/desktop/src-electron/main.ts'), 'utf8') + fs.readFileSync(path.join(root, 'apps/desktop/electron-builder.yml'), 'utf8'), /no-sandbox/);
});

test('desktop: a push to main that changes the app gives the commit a check; only that build has no version', () => {
  assert.deepEqual(build.on.push, { branches: ['main'], paths: ['apps/desktop/**', '.github/workflows/desktop-*.yml'] });
  const version = (VERSION, GITHUB_REF) => run(step(build.jobs.build, 'Check the version'), { VERSION, GITHUB_REF }).status;
  assert.equal(version('', MAIN), 0);
  assert.equal(version('', 'refs/tags/v1.2.3'), 1);
  assert.equal(version('1.2.3', 'refs/tags/v1.2.3'), 0);
  assert.equal(version('1.2.3"; id; "', MAIN), 1);
});
