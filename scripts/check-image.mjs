// Which files the image of the API may hold.
//   docker export <container> | tar -t > files; node scripts/check-image.mjs files
// Fails on a package that the API does not need at run time, a test, .git, a .env file or a key file, and when a file is
// missing that the API reads by path.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const API = '@allye-core/api';

/** bun.lock is JSON with a comma at the end of its lists; no value of it holds a comma before a bracket. */
const readLock = () => JSON.parse(fs.readFileSync(path.join(root, 'bun.lock'), 'utf8').replace(/,(\s*[}\]])/g, '$1'));

/** The names of the packages that the dependencies of the API bring, without those that only its devDependencies bring. */
export function runtimePackages({ workspaces, packages } = readLock()) {
  const names = new Set();
  const seen = new Set();
  const parts = key => key.match(/(?:@[^/]+\/)?[^/]+/g) ?? [];
  const visit = (from, dependencies) => {
    for (const name of dependencies) {
      // The nearest copy, like Node: below the package itself first, then below each package that holds it.
      const holders = parts(from);
      let key;
      for (let depth = holders.length; depth >= 0 && !key; depth -= 1) {
        const candidate = [...holders.slice(0, depth), name].join('/');
        if (candidate in packages) key = candidate;
      }
      if (!key || seen.has(key)) continue;
      seen.add(key);
      names.add(name);
      const { dependencies: needed, optionalDependencies: optional, peerDependencies: peers, optionalPeers = [] } = packages[key][2] ?? {};
      visit(key, [...Object.keys(needed ?? {}), ...Object.keys(optional ?? {}), ...Object.keys(peers ?? {}).filter(peer => !optionalPeers.includes(peer))]);
    }
  };
  visit(API, Object.keys(workspaces['apps/api'].dependencies));
  return names;
}

/** What is wrong with these files of an image. */
export function problems(files, allowed = runtimePackages()) {
  const found = new Set();
  const all = files.map(file => file.replace(/^\.?\//, ''));
  for (const file of all) {
    if (/(^|\/)\.git(\/|$)/.test(file)) found.add(`.git: ${file}`);
    if (/(^|\/)\.env(\.[^/]*)?$/.test(file)) found.add(`an environment file: ${file}`);
    if (!file.startsWith('app/')) continue;
    if (/\.(pem|key)$/.test(file) && !file.includes('/node_modules/')) found.add(`a key file: ${file}`);
    if (!/\/node_modules\//.test(file) && /(^|\/)(test|__tests__)\/|\.(spec|test)\.[cm]?[jt]s$/.test(file)) found.add(`a test: ${file}`);
    const [, name] = /.*\/node_modules\/((?:@[^/]+\/)?[^/@.][^/]*)\/package\.json$/.exec(file) ?? [];
    if (name && !allowed.has(name)) found.add(`a package that is not needed at run time: ${name}`);
  }
  for (const file of ['certs/supabase-root-2021.cer', 'dist/main.js', 'src/common/disposable-domains.json', 'src/i18n/locales/en-US.json']) {
    if (!all.includes(`app/apps/api/${file}`)) found.add(`missing: apps/api/${file}`);
  }
  if (!all.some(file => file.startsWith('app/node_modules/.prisma/client/') && file.endsWith('.node'))) found.add('missing: the generated Prisma client');
  return [...found];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const wrong = problems(fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean));
  if (wrong.length > 0) {
    console.error(wrong.slice(0, 50).join('\n'));
    process.exit(1);
  }
  console.log('The image holds only what the API needs.');
}
