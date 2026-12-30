import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { confirmProgrammaticLeave, runGuarded } from "../leave-registry";
import { useLeaveGuard } from "../use-leave-guard";

// Router-agnostic leave guard (ALY-133.2; AC-07, BR-06, D-07). No router is mounted: history entries carry
// the `idx` a router would write.
function Harness({
  dirty,
  confirm,
  onDiscard,
}: {
  dirty: boolean;
  confirm: () => Promise<boolean>;
  onDiscard?: () => void;
}) {
  useLeaveGuard(dirty, { confirm, onDiscard });
  return (
    <div>
      <a href="/in-app">in app</a>
      <a href="/in-app" target="_blank">blank</a>
      <a href="/in-app" download>download</a>
      <a href="https://example.com/x">external</a>
      <a href="mailto:a@b.c">mail</a>
      <a href="#section">hash</a>
      <a href="#">bare</a>
      <a href="#/route">hashroute</a>
      <a href="#!/route">hashbang</a>
      <a href="/in-app"><span>nested</span></a>
      <svg><a href="https://example.com/s"><text>svgext</text></a></svg>
      <svg><a href="/in-app"><text>svgin</text></a></svg>
    </div>
  );
}

const tick = (ms = 30) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const back = async (n = -1) => {
  await act(async () => {
    window.history.go(n);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};
const idx = () => (window.history.state as { idx: number }).idx;

let popstates: number;
const countPop = () => {
  popstates += 1;
};
let clicks: Event[];
const recordClick = (event: Event) => {
  clicks.push(event);
  // jsdom cannot navigate: keep the console clean
  event.preventDefault();
};

beforeEach(() => {
  popstates = 0;
  clicks = [];
  window.history.replaceState({ idx: 0 }, "", "/start");
  window.history.pushState({ idx: 1 }, "", "/draft");
  window.addEventListener("popstate", countPop);
  document.addEventListener("click", recordClick);
});
afterEach(() => {
  window.removeEventListener("popstate", countPop);
  document.removeEventListener("click", recordClick);
});

describe("useLeaveGuard", () => {
  it("clean: Back is not intercepted, links and beforeunload do not prompt", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const view = render(<Harness dirty={false} confirm={confirm} />);
    await back();
    expect(idx()).toBe(0);
    fireEvent.click(view.getByText("in app"));
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("dirty Back: asks, Keep editing restores the entry and the app never sees the first popstate", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    render(<Harness dirty confirm={confirm} />);
    await back();
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(idx()).toBe(1);
    expect(window.location.pathname).toBe("/draft");
    expect(popstates).toBe(1); // only the restoring one reached the page
  });

  it("dirty Back + Discard: onDiscard runs and the Back is repeated", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const onDiscard = vi.fn();
    render(<Harness dirty confirm={confirm} onDiscard={onDiscard} />);
    await back();
    await tick(60);
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(idx()).toBe(0);
    expect(window.location.pathname).toBe("/start");
  });

  it("dirty Forward is guarded and restored", async () => {
    await back(); // to /start, clean
    const confirm = vi.fn().mockResolvedValue(false);
    render(<Harness dirty confirm={confirm} />);
    await back(1);
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(idx()).toBe(0);
  });

  it("restores a multi-step Back with the exact distance", async () => {
    window.history.pushState({ idx: 2 }, "", "/draft2");
    const confirm = vi.fn().mockResolvedValue(false);
    render(<Harness dirty confirm={confirm} />);
    await back(-2);
    await tick();
    expect(idx()).toBe(2);
  });

  it("same-origin link click: Keep editing stays, the click is prevented", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const view = render(<Harness dirty confirm={confirm} />);
    fireEvent.click(view.getByText("in app"));
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveLength(1); // only the user's click, never repeated
    expect(clicks[0]?.defaultPrevented).toBe(true);
  });

  it("same-origin link click + Discard repeats the click once, unguarded", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const onDiscard = vi.fn();
    const view = render(<Harness dirty confirm={confirm} onDiscard={onDiscard} />);
    fireEvent.click(view.getByText("in app"));
    await tick();
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveLength(2);
  });

  it.each(["blank", "download", "external", "mail", "hash", "bare", "svgext"])("ignores the %s link", async (name) => {
    const confirm = vi.fn().mockResolvedValue(false);
    const view = render(<Harness dirty confirm={confirm} />);
    fireEvent.click(view.getByText(name));
    await tick();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(["hashroute", "hashbang", "nested"])("the %s link asks", async (name) => {
    const confirm = vi.fn().mockResolvedValue(false);
    const view = render(<Harness dirty confirm={confirm} />);
    fireEvent.click(view.getByText(name));
    await tick();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("a same-origin SVG anchor is not handled (no click() to replay) and never throws", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const view = render(<Harness dirty confirm={confirm} />);
    fireEvent.click(view.getByText("svgin"));
    await tick();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("Discard on an anchor removed while the prompt was open does not replay the click", async () => {
    let resolve: (value: boolean) => void = () => undefined;
    const confirm = vi.fn(() => new Promise<boolean>((r) => (resolve = r)));
    const onDiscard = vi.fn();
    const view = render(<Harness dirty confirm={confirm} onDiscard={onDiscard} />);
    fireEvent.click(view.getByText("in app"));
    view.unmount();
    await act(async () => resolve(true));
    expect(clicks).toHaveLength(1);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])(
    "ignores a modified or auxiliary click %o",
    async (init) => {
      const confirm = vi.fn().mockResolvedValue(false);
      const view = render(<Harness dirty confirm={confirm} />);
      fireEvent.click(view.getByText("in app"), init);
      await tick();
      expect(confirm).not.toHaveBeenCalled();
    },
  );

  it("beforeunload is prevented only while dirty", () => {
    const confirm = vi.fn();
    const view = render(<Harness dirty confirm={confirm} />);
    const first = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    view.rerender(<Harness dirty={false} confirm={confirm} />);
    const second = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
  });

  it("asks once at a time", async () => {
    let resolve: (value: boolean) => void = () => undefined;
    const confirm = vi.fn(() => new Promise<boolean>((r) => (resolve = r)));
    const view = render(<Harness dirty confirm={confirm} />);
    fireEvent.click(view.getByText("in app"));
    fireEvent.click(view.getByText("in app"));
    expect(confirm).toHaveBeenCalledTimes(1);
    await act(async () => resolve(false));
  });

  it("removes every listener on unmount", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const view = render(<Harness dirty confirm={confirm} />);
    view.unmount();
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
    await back();
    expect(idx()).toBe(0);
    const anchor = document.body.appendChild(document.createElement("a"));
    anchor.href = "/x";
    fireEvent.click(anchor);
    expect(confirm).not.toHaveBeenCalled();
  });

  describe("programmatic leave (ALY-292.1; AC-01..03, D-02)", () => {
    it("dirty + cancel: asks once, stays and discards nothing", async () => {
      const confirm = vi.fn().mockResolvedValue(false);
      const onDiscard = vi.fn();
      render(<Harness dirty confirm={confirm} onDiscard={onDiscard} />);
      const go = vi.fn();
      await expect(runGuarded(go)).resolves.toBe(false);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(go).not.toHaveBeenCalled();
      expect(onDiscard).not.toHaveBeenCalled();
    });

    it("dirty + confirm: onDiscard runs once, then the navigation, exactly as the link-click path", async () => {
      const confirm = vi.fn().mockResolvedValue(true);
      const order: string[] = [];
      const onDiscard = vi.fn(() => order.push("discard"));
      render(<Harness dirty confirm={confirm} onDiscard={onDiscard} />);
      await expect(runGuarded(() => order.push("go"))).resolves.toBe(true);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(onDiscard).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["discard", "go"]);
    });

    it("a confirmed leave releases the guard at once: a second leave does not ask again", async () => {
      const confirm = vi.fn().mockResolvedValue(true);
      render(<Harness dirty confirm={confirm} />);
      await runGuarded(() => undefined);
      await expect(confirmProgrammaticLeave()).resolves.toBe(true);
      expect(confirm).toHaveBeenCalledTimes(1);
    });

    it("clean: navigates with no prompt", async () => {
      const confirm = vi.fn().mockResolvedValue(false);
      render(<Harness dirty={false} confirm={confirm} />);
      const go = vi.fn();
      await expect(runGuarded(go)).resolves.toBe(true);
      expect(go).toHaveBeenCalledTimes(1);
      expect(confirm).not.toHaveBeenCalled();
    });

    it("a caller outside any Document (no guard mounted) navigates with no prompt", async () => {
      const go = vi.fn();
      await expect(runGuarded(go)).resolves.toBe(true);
      expect(go).toHaveBeenCalledTimes(1);
    });

    it("a prompt already open (a link click) drops the programmatic leave", async () => {
      let resolve: (value: boolean) => void = () => undefined;
      const confirm = vi.fn(() => new Promise<boolean>((r) => (resolve = r)));
      const view = render(<Harness dirty confirm={confirm} />);
      fireEvent.click(view.getByText("in app"));
      const go = vi.fn();
      await expect(runGuarded(go)).resolves.toBe(false);
      expect(go).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledTimes(1);
      await act(async () => resolve(false));
    });

    it("turning clean or unmounting unregisters the guard", async () => {
      const confirm = vi.fn().mockResolvedValue(false);
      const view = render(<Harness dirty confirm={confirm} />);
      view.rerender(<Harness dirty={false} confirm={confirm} />);
      await expect(runGuarded(() => undefined)).resolves.toBe(true);
      view.rerender(<Harness dirty confirm={confirm} />);
      view.unmount();
      await expect(runGuarded(() => undefined)).resolves.toBe(true);
      expect(confirm).not.toHaveBeenCalled();
    });
  });
});
