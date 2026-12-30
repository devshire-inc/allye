import { readFileSync } from "fs";
import { join } from "path";
import {
  createRequestStartedAtMiddleware,
  getRequestStartedAt,
} from "../../../../common/http/request-started-at.js";

describe("request entry stamp (ALY-37.7, AC-14)", () => {
  it("stamps req.requestStartedAt from the server clock and calls next", () => {
    const mw = createRequestStartedAtMiddleware(() => 1234);
    const req: any = { headers: {} };
    const next = jest.fn();
    mw(req, {} as any, next);
    expect(req.requestStartedAt).toBe(1234);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("overwrites an inbound value and ignores client headers and query", () => {
    const mw = createRequestStartedAtMiddleware(() => 5000);
    const req: any = {
      requestStartedAt: 1,
      headers: { "x-request-started-at": "1", "request-started-at": "2" },
      query: { requestStartedAt: "3" },
      body: { requestStartedAt: 4 },
    };
    mw(req, {} as any, jest.fn());
    expect(req.requestStartedAt).toBe(5000);
  });

  it("uses Date.now by default", () => {
    const before = Date.now();
    const req: any = {};
    createRequestStartedAtMiddleware()(req, {} as any, jest.fn());
    expect(req.requestStartedAt).toBeGreaterThanOrEqual(before);
    expect(req.requestStartedAt).toBeLessThanOrEqual(Date.now());
  });

  it("getRequestStartedAt only returns a finite non-negative number", () => {
    expect(getRequestStartedAt({ requestStartedAt: 10 })).toBe(10);
    expect(getRequestStartedAt({ requestStartedAt: "10" })).toBeUndefined();
    expect(getRequestStartedAt({ requestStartedAt: NaN })).toBeUndefined();
    expect(getRequestStartedAt({ requestStartedAt: -1 })).toBeUndefined();
    expect(getRequestStartedAt({})).toBeUndefined();
    expect(getRequestStartedAt(undefined)).toBeUndefined();
  });

  it("main.ts registers the stamp before helmet, cors and every other middleware", () => {
    const main = readFileSync(join(__dirname, "../../../../main.ts"), "utf8");
    const stamp = main.indexOf("app.use(createRequestStartedAtMiddleware())");
    expect(stamp).toBeGreaterThan(-1);
    for (const later of ["app.use(helmet())", "app.use(cors(", "applyJsonBodyLimit(", "useGlobalPipes("]) {
      expect(main.indexOf(later)).toBeGreaterThan(stamp);
    }
  });
});
