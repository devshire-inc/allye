import { beforeEach, describe, expect, it } from "vitest";

import { clearReauthReturn, storeReauthReturn, takeReauthReturn } from "../reauth-return";

const KEY = "allye:settings:reauth-return";

beforeEach(() => window.sessionStorage.clear());

describe("reauth-return", () => {
  it("stores only tab and action and consumes them once", () => {
    expect(storeReauthReturn({ tab: "security", action: "delete" })).toBe(true);
    expect(JSON.parse(window.sessionStorage.getItem(KEY) ?? "")).toEqual({ tab: "security", action: "delete" });
    expect(takeReauthReturn()).toEqual({ tab: "security", action: "delete" });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(takeReauthReturn()).toBeNull();
  });

  it.each(["not json", '{"tab":"x","action":"delete"}', '{"tab":"profile","action":"nuke"}', "null", "[]", '"s"'])(
    "ignores and removes %s",
    (raw) => {
      window.sessionStorage.setItem(KEY, raw);
      expect(takeReauthReturn()).toBeNull();
      expect(window.sessionStorage.getItem(KEY)).toBeNull();
    },
  );

  it("leaves the intent of another card on the same tab for that card", () => {
    storeReauthReturn({ tab: "security", action: "end-all" });
    expect(takeReauthReturn({ tab: "security", action: "delete" })).toBeNull();
    expect(takeReauthReturn({ tab: "security", action: "end-all" })).toEqual({ tab: "security", action: "end-all" });
    storeReauthReturn({ tab: "profile", action: "export" });
    takeReauthReturn({ tab: "security", action: "delete" });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("drops extra fields and can be cleared", () => {
    window.sessionStorage.setItem(KEY, '{"tab":"profile","action":"export","email":"a@b.c"}');
    expect(takeReauthReturn()).toEqual({ tab: "profile", action: "export" });
    storeReauthReturn({ tab: "profile", action: "export" });
    clearReauthReturn();
    expect(takeReauthReturn()).toBeNull();
  });
});
