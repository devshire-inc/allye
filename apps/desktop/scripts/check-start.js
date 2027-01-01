// Starts a packed Linux app and waits for its window. Needs an X screen and the command xwininfo.
//   node scripts/check-start.js dist-electron/linux-unpacked [arguments of the app]
// Fails when the app ends, when it shows no window within 60 seconds, or when its fuses are not those of fuses.js.
const { FuseState, FuseV1Options, FuseVersion, getCurrentFuseWire } = require('@electron/fuses');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fuses } = require('./fuses.js');

const SECONDS = 60;
const [folder, ...args] = process.argv.slice(2);

/** The ids of the windows of the app that a person can see: helper windows are smaller than the smallest app window. */
function visibleWindows() {
  const list = execFileSync('xwininfo', ['-root', '-tree'], { encoding: 'utf8' });
  return [...list.matchAll(/^\s+(0x[0-9a-f]+) .*\("[^"]*allye[^"]*" "[^"]*"\)\s+(\d+)x(\d+)/gim)]
    .filter(([, , width, height]) => Number(width) >= 900 && Number(height) >= 600)
    .map(([, id]) => id)
    .filter((id) => {
      try {
        return /Map State: IsViewable/.test(execFileSync('xwininfo', ['-id', id], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      } catch {
        return false; // The window closed in between.
      }
    });
}

async function main() {
  const program = fs.readdirSync(folder).map((name) => path.join(folder, name)).find((file) => /allye/i.test(path.basename(file)));
  if (!program) throw new Error(`no app in ${folder}`);

  const wire = await getCurrentFuseWire(program);
  for (const [option, on] of Object.entries(fuses)) {
    if (wire.version !== FuseVersion.V1 || wire[option] !== (on ? FuseState.ENABLE : FuseState.DISABLE)) throw new Error(`the fuse ${FuseV1Options[option]} is not ${on ? 'on' : 'off'}`);
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-start-'));
  const app = spawn(program, args, { detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home } });
  let end;
  app.on('error', (error) => { end = error.message; });
  app.on('exit', (code, signal) => { end = `exit ${code ?? signal}`; });
  try {
    for (let second = 0; second < SECONDS; second += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (end) throw new Error(`the app ended before it showed a window: ${end}`);
      if (visibleWindows().length > 0) {
        // A start that fails late ends the app right after its window.
        await new Promise((resolve) => setTimeout(resolve, 3000));
        if (end) throw new Error(`the app ended after it showed its window: ${end}`);
        console.log(`The packed app shows its window after ${second + 1} s, and its fuses are right.`);
        return;
      }
    }
    throw new Error(`the app shows no window within ${SECONDS} seconds`);
  } finally {
    try { process.kill(-app.pid, 'SIGKILL'); } catch { /* already ended */ }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
