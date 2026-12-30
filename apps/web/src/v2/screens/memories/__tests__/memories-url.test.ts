// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  activeFilterCount,
  legacyRedirectTarget,
  memoriesHref,
  normalizeQuery,
  parseMemoriesSearch,
  serializeMemoriesState,
  toReaderParams,
} from "../memories-url";

const ID = "3f2b8c1e-5a4d-4e7b-9c10-0a1b2c3d4e5f";
const parse = (search: string) => parseMemoriesSearch(new URLSearchParams(search));

describe("parseMemoriesSearch (D-15)", () => {
  it("returns the defaults for an empty query string", () => {
    expect(parse("")).toEqual({
      memory: undefined, creating: false, q: undefined, sort: "updated", sectors: [], tags: [],
      imp: undefined, scope: undefined, lens: false, depth: 1,
    });
  });

  it("accepts a full valid contract", () => {
    const state = parse(
      `memory=${ID}&new=1&q=%20hello%20&sort=importance&sectors=decisions,plans&tags=a,b&imp=high&scope=team&lens=1&depth=2`,
    );
    expect(state).toEqual({
      memory: ID, creating: true, q: "hello", sort: "importance", sectors: ["decisions", "plans"], tags: ["a", "b"],
      imp: "high", scope: "team", lens: true, depth: 2,
    });
  });

  it("ignores invalid values", () => {
    const state = parse("memory=../x&new=true&sort=oldest&sectors=bogus,decisions,decisions&imp=urgent&scope=all&lens=yes&depth=3");
    expect(state).toMatchObject({
      memory: undefined, creating: false, sort: "updated", sectors: ["decisions"], imp: undefined, scope: undefined,
      lens: false, depth: 1,
    });
  });

  it.each(["%2e%2e", "..", `${ID}/../x`, `${ID}x`, "", "<img onerror=1>", "javascript:alert(1)"])(
    "rejects %s as a memory id",
    (value) => {
      expect(parse(`memory=${encodeURIComponent(value)}`).memory).toBeUndefined();
      expect(parse(`memory=${value}`).memory).toBeUndefined();
    },
  );

  it("ignores a repeated key", () => {
    expect(parse(`memory=${ID}&memory=${ID}`).memory).toBeUndefined();
    expect(parse("sort=created&sort=importance").sort).toBe("updated");
  });

  it("lowercases the uuid", () => {
    expect(parse(`memory=${ID.toUpperCase()}`).memory).toBe(ID);
  });

  it("truncates q at 2000 characters without splitting a surrogate pair", () => {
    expect(parse(`q=${"a".repeat(2500)}`).q).toHaveLength(2000);
    const q = parse(`q=${encodeURIComponent("a".repeat(1999) + "😀")}`).q as string;
    expect(q).toBe("a".repeat(1999));
  });

  it("treats a blank q as absent", () => {
    expect(parse("q=%20%20").q).toBeUndefined();
  });

  it("caps tags at 20, dedupes and drops empties and oversized ones", () => {
    const many = Array.from({ length: 30 }, (_, i) => `t${i}`).join(",");
    expect(parse(`tags=${many}`).tags).toHaveLength(20);
    expect(parse("tags=a,,a, b ,").tags).toEqual(["a", "b"]);
    expect(parse(`tags=${"x".repeat(101)},ok`).tags).toEqual(["ok"]);
  });
});

describe("serializeMemoriesState", () => {
  it("omits defaults and empty values", () => {
    expect(serializeMemoriesState(parse("")).toString()).toBe("");
    expect(serializeMemoriesState({ sort: "updated", depth: 1, sectors: [], tags: [] }).toString()).toBe("");
  });

  it("round-trips a full state", () => {
    const search = `memory=${ID}&new=1&q=a+b%26c&sort=created&sectors=decisions%2Cplans&tags=x%2Cy&imp=low&scope=personal&lens=1&depth=2`;
    const state = parse(search);
    expect(parse(serializeMemoriesState(state).toString())).toEqual(state);
  });

  it("keeps unknown params of the base and rewrites the contract keys", () => {
    const base = new URLSearchParams(`foo=bar&memory=${ID}&q=old`);
    const next = serializeMemoriesState({ q: "new" }, base);
    expect(next.get("foo")).toBe("bar");
    expect(next.get("q")).toBe("new");
    expect(next.has("memory")).toBe(false);
  });

  it("encodes hostile text instead of splicing it into the URL", () => {
    const href = memoriesHref({ q: "a&memory=evil#x" });
    expect(href).toBe("/memories?q=a%26memory%3Devil%23x");
    expect(parse(href.split("?")[1]).memory).toBeUndefined();
  });

  it("drops invalid values passed in", () => {
    const next = serializeMemoriesState({ memory: "../x", sectors: ["nope", "plans"], tags: ["a,b", " "], sort: "zzz" as never });
    expect(next.toString()).toBe("sectors=plans");
  });
});

describe("toReaderParams / activeFilterCount", () => {
  it("maps the sort and the filters to the API params", () => {
    const state = parse("q=hi&sort=importance&sectors=plans&tags=a&imp=high&scope=team");
    expect(toReaderParams(state)).toEqual({
      sort: "priority", order: "desc", query: "hi", sectors: ["plans"], tags: ["a"], importance: "high", scope: "team",
    });
    expect(activeFilterCount(state)).toBe(4);
    expect(toReaderParams(parse("sort=created"))).toEqual({ sort: "createdAt", order: "desc" });
    expect(activeFilterCount(parse("q=hi&sort=created"))).toBe(0);
  });
});

describe("normalizeQuery", () => {
  it("handles non-strings", () => {
    expect(normalizeQuery(null)).toBeUndefined();
    expect(normalizeQuery(undefined)).toBeUndefined();
  });
});

describe("legacyRedirectTarget (AC-04)", () => {
  it.each(["/memories/browse", "/memories/browse/", "/memories/dashboard", "/memories/nope/deep", "/hq/memories/browse"])(
    "sends %s to /memories",
    (path) => {
      expect(legacyRedirectTarget(path, "")).toBe("/memories");
    },
  );

  it("maps ?search= to q on every legacy route", () => {
    expect(legacyRedirectTarget("/memories/browse", "?search=auth%20flow")).toBe("/memories?q=auth+flow");
    expect(legacyRedirectTarget("/memories/graph-v2", "?search=x")).toBe("/memories?q=x");
    expect(legacyRedirectTarget("/memories/browse", "?search=%20")).toBe("/memories");
  });

  it("maps a valid root of graph-v2 to memory + lens", () => {
    const target = legacyRedirectTarget("/memories/graph-v2/", `?root=${ID}`) as string;
    expect(parse(target.split("?")[1])).toMatchObject({ memory: ID, lens: true });
  });

  it.each(["", "../x", "%2e%2e", "..%2fx", `${ID}&root=${ID}`])("ignores root=%s", (root) => {
    expect(legacyRedirectTarget("/memories/graph-v2", `?root=${root}`)).toBe("/memories");
  });

  it("ignores a repeated root and a root outside graph-v2", () => {
    expect(legacyRedirectTarget("/memories/graph-v2", `?root=${ID}&root=${ID}`)).toBe("/memories");
    expect(legacyRedirectTarget("/memories/browse", `?root=${ID}`)).toBe("/memories");
  });

  it("returns null for the reader and the full graph", () => {
    expect(legacyRedirectTarget("/memories", "?search=x")).toBeNull();
    expect(legacyRedirectTarget("/memories/", "")).toBeNull();
    expect(legacyRedirectTarget("/memories/graph", `?root=${ID}`)).toBeNull();
    expect(legacyRedirectTarget("/memories/graph/", "")).toBeNull();
  });

  it("returns a router-relative path (no origin, no hash) so HashRouter keeps its hash route", () => {
    const target = legacyRedirectTarget("/memories/browse", "?search=a#/x") as string;
    expect(target.startsWith("/memories")).toBe(true);
    expect(target).not.toContain("#");
    expect(target).not.toContain("://");
  });
});
