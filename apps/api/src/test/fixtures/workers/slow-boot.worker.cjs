"use strict";
/**
 * Test fixture of the isolated content-guard pool (ALY-54 D-01, content-guard-worker-boot.spec.ts): a worker
 * whose entry takes BOOT_MS to load before it can take a message, like a cold worker on a loaded machine.
 * It answers every message like a validate job that finds nothing ({ id, result: null }), except the text
 * "hang", which it never answers (the job's wall-clock timeout must still apply once the worker is online).
 * The slow boot sleeps with Atomics.wait, so it burns no CPU.
 */
const { parentPort } = require("worker_threads");

const BOOT_MS = 1500;
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BOOT_MS);

if (parentPort) {
  const port = parentPort;
  port.on("message", (message) => {
    if (message && message.text === "hang") return;
    port.postMessage({ id: message && message.id, result: null });
  });
}
