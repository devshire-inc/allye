import { KbAttachmentOrphanSweeper } from "../../../../../modules/kb/attachments/orphans.sweeper.js";
import { KbVersionBytesMetric } from "../../../../../modules/kb/limits/version-bytes.metric.js";
import { KbPurgeSweeper } from "../../../../../modules/kb/trash/purge.sweeper.js";
import { KbSessionSweeper } from "../../../../../modules/kb/versions/kb-session-sweeper.js";

/**
 * Behavioral AC-40: with the shared advisory lock held by another instance (runExclusive answers null and
 * never runs the batch) the scheduled `tick` of every sweeper does nothing: it touches no repository,
 * storage, contributor or content gate. Each collaborator is a proxy that FAILS on any access.
 */
function untouchable(name: string): never {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`${name}.${String(prop)} was touched while the sweeper lock is held elsewhere`);
      },
    },
  ) as never;
}

function heldLock() {
  const names: string[] = [];
  const lock = {
    runExclusive: jest.fn(async (name: string) => {
      names.push(name);
      return null;
    }),
  };
  return { lock: lock as never, names, calls: lock.runExclusive };
}

describe("every sweeper tick is a no-op while another instance holds the lock (AC-40)", () => {
  it("session sweeper", async () => {
    const { lock, names, calls } = heldLock();
    await new KbSessionSweeper(lock, untouchable("versions")).tick();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(names).toEqual(["kb-session-close"]);
  });

  it("purge sweeper", async () => {
    const { lock, calls } = heldLock();
    const config = { get: () => undefined } as never;
    await new KbPurgeSweeper(lock, untouchable("repository"), untouchable("contributors"), config).tick();
    expect(calls).toHaveBeenCalled();
    for (const call of calls.mock.calls) expect(String(call[0])).toMatch(/^kb-/);
  });

  it("attachment orphan sweeper", async () => {
    const { lock, calls } = heldLock();
    await new KbAttachmentOrphanSweeper(lock, untouchable("repo"), untouchable("storage"), untouchable("gate")).tick();
    expect(calls).toHaveBeenCalled();
  });

  it("version bytes metric", async () => {
    const { lock, names, calls } = heldLock();
    await new KbVersionBytesMetric(lock).tick();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(names).toEqual(["kb-version-bytes"]);
  });
});
