// The one Node and Bun version of this repository: .node-version and packageManager of package.json.
//   node scripts/check-tools.mjs                before an install: stops with another Node major or Bun version
//   node scripts/check-tools.mjs --installed    after an install: the programs that install scripts bring are there
//   node scripts/check-tools.mjs --repository   no file of the repository sets another version or has a second lockfile
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const NODE = read('.node-version').trim();
const BUN = JSON.parse(read('package.json')).packageManager.replace(/^bun@/, '');
const major = version => version.split('.')[0];

/** What is wrong with the tools of this install; empty when they are right. */
function tools() {
  const problems = [];
  if (major(process.versions.node) !== major(NODE)) {
    problems.push(`This repository needs Node ${NODE}, this is Node ${process.versions.node}. Run: mise install   (or get it from https://nodejs.org/dist/v${NODE}/)`);
  }
  // Every package manager writes its name and version here; without it no install runs.
  const [, name, version] = /^([^/\s]+)\/(\S+)/.exec(process.env.npm_config_user_agent ?? '') ?? [];
  if (name && (name !== 'bun' || version !== BUN)) {
    problems.push(`This repository needs Bun ${BUN}, this is ${name} ${version}. Run: mise install   (or: curl -fsSL https://bun.com/install | bash -s bun-v${BUN})   then: bun install`);
  }
  return problems;
}

/** Programs that a trusted install script brings. A package that this install left out is not checked. */
function installed() {
  const has = file => fs.existsSync(path.join(root, 'node_modules', file));
  const problems = [];
  if (has('@prisma/client') && has('prisma') && !has('.prisma/client/schema.prisma')) {
    problems.push('The Prisma client is not generated: the install script of @prisma/engines did not run (trustedDependencies of package.json). Then run: bun run --cwd apps/api db:generate');
  }
  if (has('electron') && !process.env.ELECTRON_SKIP_BINARY_DOWNLOAD && !(has('electron/path.txt') && has(`electron/dist/${read('node_modules/electron/path.txt').trim()}`))) {
    problems.push('The Electron program is missing: the install script of electron did not run (trustedDependencies of package.json)');
  }
  return problems;
}

/** Settings of a Node or Bun version outside the two files, and lockfiles of another package manager. */
function repository() {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const problems = [];
  /** The images of Node and Bun that a text names, in a Dockerfile or for a job of a workflow. */
  const images = (text, wrong) => {
    for (const [, image, version] of text.matchAll(/\b(node|oven\/bun):v?(\d[\w.]*)/g)) {
      if (version !== (image === 'node' ? NODE : BUN)) wrong(`${image}:${version}`);
    }
  };
  for (const file of [...new Set(listed.stdout.split('\0'))].filter(item => item && fs.existsSync(path.join(root, item)))) {
    const name = path.basename(file);
    const wrong = text => problems.push(`${file}: ${text}`);
    if (/^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$/.test(name) || (name === 'bun.lock' && file !== name)) {
      wrong('the only lockfile is bun.lock of the root');
    } else if (/^(\.node-version|\.nvmrc|\.bun-version|\.tool-versions)$/.test(name) && file !== '.node-version') {
      wrong('the versions are only in .node-version and package.json of the root');
    } else if (name === 'package.json') {
      const { engines, devEngines, volta, packageManager } = JSON.parse(read(file));
      if (engines?.node || engines?.bun || engines?.npm || devEngines?.runtime || devEngines?.packageManager?.version || volta) wrong('sets a version of Node, Bun or npm');
      if (packageManager && file !== name) wrong('declares its own package manager');
    } else if (/^\.?mise(\.[\w-]+)?\.toml$/.test(name)) {
      if (/^\s*["']?(node|bun)["']?\s*=/m.test(read(file))) wrong('repeats a version');
    } else if (/^\.github\/.*\.ya?ml$/.test(file)) {
      for (const [, key, value] of read(file).matchAll(/^[\s-]*(node-version(?:-file)?|bun-version(?:-file)?)\s*:\s*["']?([^"'#\n]*?)["']?\s*(?:#.*)?$/gm)) {
        if (value !== { 'node-version-file': '.node-version', 'bun-version-file': 'package.json' }[key]) wrong(`${key}: ${value}`);
      }
      images(read(file), wrong);
    } else if (/^(.*\.)?Dockerfile(\..+)?$/.test(name)) {
      images(read(file), wrong);
      for (const [, tool, version] of read(file).matchAll(/\b(NODE|BUN)_VERSION[=\s]+["']?v?(\d[\w.]*)/g)) {
        if (version !== (tool === 'NODE' ? NODE : BUN)) wrong(`${tool}_VERSION ${version}`);
      }
    } else if (name.endsWith('.md')) {
      // "Node 22", "Node.js >=22.12.0 <23", "| Node.js | >=22 |": a documented requirement. Electron ships its own Node.
      read(file).split('\n').forEach((line, index) => {
        if (/electron/i.test(line)) return;
        for (const [, tool, version] of line.matchAll(/\b(node(?:\.?js)?|bun)\b[*`]*(?:\s*\|)?\s*[*`]*(?:version\s+)?(?:[<>=~^]+\s*|@|v)?(\d+(?:\.\d+)*)/gi)) {
          const wanted = /^bun$/i.test(tool) ? BUN : NODE;
          if (version !== wanted && !wanted.startsWith(`${version}.`)) problems.push(`${file}:${index + 1}: ${tool} ${version}`);
        }
      });
    }
  }
  return problems;
}

const mode = process.argv[2];
const problems = mode === '--repository' ? repository() : mode === '--installed' ? installed() : tools();
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
