import "@testing-library/jest-dom";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { teamScopeStore } from "@/lib/team-scope-store";
import { installFastComputedStyle } from "./fast-computed-style";
import { installFastWaitFor } from "./fast-wait-for";

installFastComputedStyle();
installFastWaitFor();

// waitFor and findBy give up after 1 second by default, which a busy machine passes in correct tests.
configure({ asyncUtilTimeout: 10_000 });

// React Query stays loaded between files: an earlier test may have left it offline or without the focus.
onlineManager.setOnline(true);
focusManager.setFocused(undefined);

// The team scope (ALY-156 D-15) is module state: every test starts unset (unscoped, as without a provider).
afterEach(() => {
  teamScopeStore.reset();
});

// Radix Context Menu uses DOMRect.fromRect for pointer anchoring; jsdom may omit DOMRect or fromRect.
function ensureDOMRectForRadix() {
  const G = globalThis as unknown as { DOMRect?: typeof DOMRect };
  if (typeof G.DOMRect === "function" && typeof G.DOMRect.fromRect === "function") return;
  if (typeof G.DOMRect === "function" && typeof G.DOMRect.fromRect !== "function") {
    (G.DOMRect as unknown as { fromRect: (init?: DOMRectInit) => DOMRect }).fromRect = (init) =>
      new G.DOMRect!(init?.x ?? 0, init?.y ?? 0, init?.width ?? 0, init?.height ?? 0);
    return;
  }
  class DOMRectPoly implements DOMRect {
    static fromRect(init?: DOMRectInit): DOMRect {
      return new DOMRectPoly(init?.x ?? 0, init?.y ?? 0, init?.width ?? 0, init?.height ?? 0);
    }
    constructor(
      public x = 0,
      public y = 0,
      public width = 0,
      public height = 0,
    ) {}
    get top() {
      return this.y;
    }
    get left() {
      return this.x;
    }
    get bottom() {
      return this.y + this.height;
    }
    get right() {
      return this.x + this.width;
    }
    toJSON() {
      return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, left: this.left, bottom: this.bottom, right: this.right };
    }
  }
  G.DOMRect = DOMRectPoly as unknown as typeof DOMRect;
}
ensureDOMRectForRadix();

// Radix Select / Dialog rely on pointer capture in JSDOM
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

// Radix Select calls scrollIntoView on listbox options; jsdom may omit or stub it incorrectly.
Element.prototype.scrollIntoView = function scrollIntoView() {}


// ---------------------------------------------------------------------------
// localStorage — vitest's jsdom runs at about:blank (opaque origin), which
// makes `window.localStorage` throw on access. Patch Storage.prototype with
// in-memory implementations and replace window.localStorage with an object
// whose prototype is Storage.prototype, so:
//   - localStorage.{getItem,setItem,removeItem,clear,key,length} all work
//   - vi.spyOn(Storage.prototype, 'getItem') still intercepts calls, because
//     localStorage.getItem resolves to the spy through the prototype chain
// ---------------------------------------------------------------------------
const __localStore = new Map<string, string>();
Object.defineProperty(Storage.prototype, "getItem", {
  configurable: true,
  writable: true,
  value: function getItem(key: string) {
    return __localStore.get(String(key)) ?? null;
  },
});
Object.defineProperty(Storage.prototype, "setItem", {
  configurable: true,
  writable: true,
  value: function setItem(key: string, value: string) {
    __localStore.set(String(key), String(value));
  },
});
Object.defineProperty(Storage.prototype, "removeItem", {
  configurable: true,
  writable: true,
  value: function removeItem(key: string) {
    __localStore.delete(String(key));
  },
});
Object.defineProperty(Storage.prototype, "clear", {
  configurable: true,
  writable: true,
  value: function clear() {
    __localStore.clear();
  },
});
Object.defineProperty(Storage.prototype, "key", {
  configurable: true,
  writable: true,
  value: function key(index: number) {
    return Array.from(__localStore.keys())[index] ?? null;
  },
});
Object.defineProperty(Storage.prototype, "length", {
  configurable: true,
  get() {
    return __localStore.size;
  },
});

const __fakeLocalStorage = Object.create(Storage.prototype) as Storage;
Object.defineProperty(window, "localStorage", {
  value: __fakeLocalStorage,
  writable: true,
  configurable: true,
});

// sessionStorage shares Storage.prototype; same opaque-origin block applies.
// Both stub instances delegate to the same in-memory store via the prototype,
// which mirrors how vi.spyOn(Storage.prototype, ...) treats them uniformly.
const __fakeSessionStorage = Object.create(Storage.prototype) as Storage;
Object.defineProperty(window, "sessionStorage", {
  value: __fakeSessionStorage,
  writable: true,
  configurable: true,
});

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  }),
});
