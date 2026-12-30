// What web.yml and the desktop workflows do, with stand-ins for wrangler and gh. Needs the packages of the root.
// Run: node --test scripts/workflows.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const read = name => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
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

test('web: starts for the web app only, and each branch has its own environment and project', () => {
  assert.deepEqual(web.on.push, { branches: ['develop', 'main'], paths: ['apps/web/**', 'package.json', 'bun.lock', 'turbo.json', '.github/workflows/web.yml'] });
  assert.equal(deploy.if, "${{ github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/main' }}");
  const { PROJECT } = step(deploy, 'Deploy to Cloudflare').env;
  assert.deepEqual([DEVELOP, MAIN].map(ref => evaluate(deploy.environment, ref)), ['hml', 'prod']);
  assert.equal(PROJECT, "${{ github.ref == 'refs/heads/main' && 'allye-app' || secrets.CLOUDFLARE_PAGES_PROJECT_HML }}");
});

test('web: Node is new enough for the locked wrangler', () => {
  const { version, engines } = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/wrangler/package.json'), 'utf8'));
  assert.equal(version, JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies.wrangler, 'the installed one is the locked one');
  const least = Number(/^>=(\d+)\./.exec(engines.node)[1]);
  const major = Number(step(deploy, 'Setup Node').with['node-version']);
  // setup-node takes the newest release of the major version.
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

test('desktop: publishes only with the update files of the three systems, as a draft until every file is there', () => {
  const release = step(publish.jobs.publish, 'Publish the release');
  const tool = (failOn = 'never') => ({ 'bin/gh': `#!/bin/sh\necho "$*" >> "$LOG"\ncase "$*" in *${failOn}*) exit 1 ;; esac\n` });
  const files = Object.fromEntries(['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'Allye-1.2.3-win.exe'].map(name => [`files/${name}`, 'x']));
  const ok = run(release, { TAG: 'v1.2.3' }, { ...tool(), ...files });
  assert.equal(ok.status, 0, ok.out);
  assert.deepEqual(ok.log.trim().split('\n'), [
    'release create v1.2.3 files/Allye-1.2.3-win.exe files/latest-linux.yml files/latest-mac.yml files/latest.yml --verify-tag --draft --title Allye v1.2.3 --notes Allye v1.2.3',
    'release edit v1.2.3 --draft=false --latest',
  ]);
  const existing = run(release, { TAG: 'v1.2.3' }, { ...tool('create'), ...files });
  assert.equal(existing.status, 1);
  assert.doesNotMatch(existing.log, /edit/, 'a release that exists is not touched');
  for (const name of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml']) {
    const { [`files/${name}`]: _, ...rest } = files;
    const r = run(release, { TAG: 'v1.2.3' }, { ...tool(), ...rest });
    assert.deepEqual([r.status, r.log], [1, ''], name);
  }
});

test('desktop: a push to main that changes the app gives the commit a check; only that build has no version', () => {
  assert.deepEqual(build.on.push, { branches: ['main'], paths: ['apps/desktop/**', '.github/workflows/desktop-*.yml'] });
  const version = (VERSION, GITHUB_REF) => run(step(build.jobs.build, 'Check the version'), { VERSION, GITHUB_REF }).status;
  assert.equal(version('', MAIN), 0);
  assert.equal(version('', 'refs/tags/v1.2.3'), 1);
  assert.equal(version('1.2.3', 'refs/tags/v1.2.3'), 0);
  assert.equal(version('1.2.3"; id; "', MAIN), 1);
});
