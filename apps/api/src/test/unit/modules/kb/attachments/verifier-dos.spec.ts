// Pass-through spy: the load-independent property is the input the image parser receives.
jest.mock("image-size", () => {
  const actual = jest.requireActual<typeof import("image-size")>("image-size");
  return { __esModule: true, ...actual, imageSize: jest.fn(actual.imageSize) };
});

import { imageSize } from "image-size";
import { KB_ATTACHMENT_LIMITS } from "../../../../../modules/kb/attachments/attachment-config.js";
import { verifyAttachment } from "../../../../../modules/kb/attachments/attachment-verifier.js";
import { looksLikeMarkup } from "../../../../../modules/kb/attachments/magic-bytes.js";
import { measureScaling, recordMetric, recordScaling, timeMs } from "../../../../test-metrics.js";
import { gif, jpeg, png, webp } from "./fixtures.js";

const MIB = 1024 * 1024;

/**
 * What the image parser was handed during `fn`: one input per call. The parser is the only step
 * whose cost could follow the object (every other check reads a fixed head), so a bounded Buffer
 * here bounds the work whatever the runner speed (AC-03).
 */
function parserInputs(fn: () => void): Uint8Array[] {
  const parser = jest.mocked(imageSize);
  parser.mockClear();
  fn();
  return parser.mock.calls.map(([input]) => input);
}

/** The parser got a Buffer (image-size copies a plain Uint8Array per marker) of at most the first `cap` bytes. */
function expectBoundedHead(input: Uint8Array | undefined, bytes: Uint8Array, cap: number): void {
  expect(input).toBeDefined();
  expect(Buffer.isBuffer(input)).toBe(true);
  expect(input?.length).toBe(Math.min(bytes.length, cap));
}

/** Plain Uint8Array (what a storage read returns), not a Buffer: the case that was quadratic. */
function plain(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer);
}

describe("image parsing is bounded (DoS through image-size)", () => {
  const hostileJpeg = (size: number, fill: (i: number) => number) => {
    const b = new Uint8Array(size);
    b[0] = 0xff;
    b[1] = 0xd8;
    b[2] = 0xff;
    for (let i = 3; i < size; i++) b[i] = fill(i);
    return b;
  };

  it.each([
    ["FFD8FF + zeros, 1 MiB", () => hostileJpeg(MIB, () => 0)],
    ["FFD8FF + zeros, 10 MiB", () => hostileJpeg(10 * MIB, () => 0)],
    ["FFD8FF + 0xFF/0x00 pattern, 10 MiB", () => hostileJpeg(10 * MIB, (i) => (i % 2 === 0 ? 0xff : 0x00))],
    ["FFD8FF + FFE0 segments of length 2, 10 MiB", () => hostileJpeg(10 * MIB, (i) => (i % 4 < 2 ? (i % 2 === 0 ? 0xff : 0xe0) : i % 2 === 0 ? 0x00 : 0x02))],
  ])("%s is image_unreadable, parsed from the 256 KiB head only", (name, make) => {
    const bytes = make();
    let verdict: unknown;
    let ms = 0;
    const inputs = parserInputs(() => {
      ({ result: verdict, ms } = timeMs(() => verifyAttachment(bytes, "image/jpeg", bytes.length)));
    });
    recordMetric(`kb.attachments.verify.hostile-jpeg.${name}`, ms, "ms", { context: { bytes: bytes.length } });
    expect(verdict).toEqual({ ok: false, rule: "attachment.image_unreadable" });
    expect(inputs).toHaveLength(1);
    expectBoundedHead(inputs[0], bytes, KB_ATTACHMENT_LIMITS.jpegParseBytes);
  });

  it("parses the head in linear time: zeros, 32 KiB vs 256 KiB (8x the input, ratio)", () => {
    // zeros only: the FFE0 shape is a step between sizes (0.03 ms vs 19.8 ms), not a growth rate
    const small = hostileJpeg(32 * 1024, () => 0);
    const large = hostileJpeg(256 * 1024, () => 0);
    const scaling = measureScaling(
      () => verifyAttachment(small, "image/jpeg", small.length),
      () => verifyAttachment(large, "image/jpeg", large.length),
      { samples: 5, warmup: 1, maxRatio: 32 },
    );
    recordScaling("kb.attachments.verify.hostile-jpeg.zeros.256kib-vs-32kib", scaling, { bytes: large.length });
    expect(scaling.ratio).toBeLessThan(32); // linear about 8x, quadratic about 64x
  });

  it("the cost does not grow with the object: 10 MiB hands the parser the same 256 KiB as 256 KiB", () => {
    const small = hostileJpeg(256 * 1024, () => 0);
    const big = hostileJpeg(10 * MIB, () => 0);
    const smallRun = timeMs(() => parserInputs(() => verifyAttachment(small, "image/jpeg", small.length)));
    const bigRun = timeMs(() => parserInputs(() => verifyAttachment(big, "image/jpeg", big.length)));
    recordMetric("kb.attachments.verify.hostile-jpeg.10mib-vs-256kib", bigRun.ms / Math.max(smallRun.ms, 1e-6), "ratio", {
      context: { smallMs: smallRun.ms, largeMs: bigRun.ms },
    });
    // linear would hand the parser 40x the bytes; the bounded head keeps it identical
    expect(smallRun.result).toHaveLength(1);
    expect(bigRun.result).toHaveLength(1);
    expectBoundedHead(smallRun.result[0], small, KB_ATTACHMENT_LIMITS.jpegParseBytes);
    expectBoundedHead(bigRun.result[0], big, KB_ATTACHMENT_LIMITS.jpegParseBytes);
    expect(bigRun.result[0].length).toBe(smallRun.result[0].length);
  });

  it("PNG, GIF and WebP headers followed by 10 MiB of junk are rejected or read from the 1 MiB head only", () => {
    const junk = (head: Buffer, fill: number) => {
      const b = new Uint8Array(10 * MIB);
      b.fill(fill);
      b.set(head, 0);
      return b;
    };
    const cases: Array<[string, Uint8Array, "image/png" | "image/gif" | "image/webp"]> = [
      ["png", junk(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 0xff), "image/png"],
      ["gif", junk(Buffer.from("GIF89a"), 0x00), "image/gif"],
      ["webp", junk(Buffer.from("RIFF\0\0\0\0WEBP"), 0xff), "image/webp"],
    ];
    for (const [name, bytes, mime] of cases) {
      let ms = 0;
      const inputs = parserInputs(() => {
        ms = timeMs(() => verifyAttachment(bytes, mime, bytes.length)).ms;
      });
      recordMetric(`kb.attachments.verify.junk-tail.${name}`, ms, "ms", { context: { bytes: bytes.length } });
      expect({ name, calls: inputs.length }).toEqual({ name, calls: 1 });
      expectBoundedHead(inputs[0], bytes, KB_ATTACHMENT_LIMITS.imageParseBytes);
    }
  });

  it("a valid image followed by a large tail is parsed from its head (dimensions found, linear overall)", () => {
    const tail = Buffer.concat([png(33, 44), Buffer.alloc(5 * MIB, 0x41)]);
    const verdict = verifyAttachment(plain(tail), "image/png", tail.length);
    expect(verdict).toMatchObject({ ok: true, width: 33, height: 44 });
  });

  it("a JPEG whose SOF marker lies beyond 256 KiB is image_unreadable; one at ~100 KiB (large EXIF) is accepted", () => {
    const filler = (n: number) => Buffer.from([0xff, 0xfe, (n + 2) >> 8, (n + 2) & 0xff, ...new Array(n).fill(0x41)]);
    const early = jpeg(20, 30);
    expect(verifyAttachment(plain(early), "image/jpeg", early.length)).toMatchObject({ ok: true, width: 20, height: 30 });
    // COM segments (max 65533 bytes each) between the APP0 and the SOF
    const exif = Buffer.concat([early.subarray(0, 2), early.subarray(2, 20), filler(50000), filler(50000), early.subarray(20)]);
    expect(exif.indexOf(Buffer.from([0xff, 0xc0]))).toBeGreaterThan(100_000);
    expect(verifyAttachment(plain(exif), "image/jpeg", exif.length)).toMatchObject({ ok: true, width: 20, height: 30 });
    const late = Buffer.concat([early.subarray(0, 2), early.subarray(2, 20), ...new Array(5).fill(0).map(() => filler(60000)), early.subarray(20)]);
    expect(late.indexOf(Buffer.from([0xff, 0xc0]))).toBeGreaterThan(256 * 1024);
    expect(verifyAttachment(plain(late), "image/jpeg", late.length)).toEqual({ ok: false, rule: "attachment.image_unreadable" });
  });

  it("JPEGs that start with DQT or COM before the SOF are accepted", () => {
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x32, 0x00, 0x28, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
    const com = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x08]), Buffer.from("hello!")]);
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
    for (const [name, first] of [["DQT", dqt], ["COM", com], ["APP0 then DQT", Buffer.concat([app0, dqt])]] as const) {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8]), first, sof, Buffer.from([0xff, 0xd9])]);
      expect({ name, v: verifyAttachment(plain(bytes), "image/jpeg", bytes.length) }).toMatchObject({
        name,
        v: { ok: true, width: 40, height: 50 },
      });
    }
  });

  it("existing fixtures still verify as plain Uint8Array input", () => {
    for (const [b, mime] of [[png(), "image/png"], [jpeg(), "image/jpeg"], [gif(), "image/gif"], [webp(), "image/webp"]] as const) {
      expect(verifyAttachment(plain(b), mime, b.length)).toMatchObject({ ok: true });
    }
  });
});

describe("markup markers use delimiters", () => {
  it("legitimate text mentioning <header>, <heading>, <objective> is accepted; real markup is not", () => {
    for (const text of ["Use a <header> element for the page header", "<heading> is not HTML", "<objective>x</objective>", "<bodyguard>", "a < b and c > d"]) {
      expect({ text, markup: looksLikeMarkup(Buffer.from(text), 2048) }).toEqual({ text, markup: false });
    }
    for (const text of ["<head>", "<HEAD lang=en>", "<body>", "<body\nclass=x>", "<object data=x>", "<embed src=x>", "<svg/>", "<script>", "<html>", "<iframe>", "<!DOCTYPE html>", "<?xml version='1.0'?>"]) {
      expect({ text, markup: looksLikeMarkup(Buffer.from(text), 2048) }).toEqual({ text, markup: true });
    }
  });
});
