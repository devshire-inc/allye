/**
 * ALY-38.7 (D-04, AC-12): routing by options.version, no cross-version fallback.
 */
import { VersionedEmbeddingPort } from "../../../../modules/llm/infrastructure/versioned-embedding.port";
import {
  EmbeddingError,
  EmbeddingVersionUnavailableError,
  type EmbeddingVersion,
} from "../../../../modules/llm/ports/embedding.port";
import { createFakeEmbeddingPort } from "../../../mocks";

describe("VersionedEmbeddingPort", () => {
  const setup = () => {
    const v1 = createFakeEmbeddingPort();
    const v2 = createFakeEmbeddingPort();
    return { v1, v2, port: new VersionedEmbeddingPort(v1, v2) };
  };

  it.each(["embedDocument", "embedQuery"] as const)("%s routes undefined and v1 to v1, v2 to v2", async (m) => {
    const { v1, v2, port } = setup();
    await port[m]("t");
    await port[m]("t", { version: "v1" });
    expect(v1[m]).toHaveBeenCalledTimes(2);
    expect(v2[m]).not.toHaveBeenCalled();
    await port[m]("t", { version: "v2" });
    expect(v2[m]).toHaveBeenCalledTimes(1);
    expect(v1[m]).toHaveBeenCalledTimes(2);
  });

  it("embedDocuments routes the same way and forwards the options untouched", async () => {
    const { v1, v2, port } = setup();
    const signal = new AbortController().signal;
    await port.embedDocuments(["a"], { signal, timeoutMs: 5 });
    await port.embedDocuments(["a"], { version: "v2", signal, timeoutMs: 7, intent: "document" });
    expect(v1.embedDocuments).toHaveBeenCalledWith(["a"], { signal, timeoutMs: 5 });
    expect(v2.embedDocuments).toHaveBeenCalledWith(["a"], {
      version: "v2",
      signal,
      timeoutMs: 7,
      intent: "document",
    });
  });

  it("v2 not configured: typed error for every method, v1 is never called", async () => {
    const v1 = createFakeEmbeddingPort();
    const port = new VersionedEmbeddingPort(v1, null);
    for (const call of [
      () => port.embedDocument("t", { version: "v2" }),
      () => port.embedQuery("t", { version: "v2" }),
      () => port.embedDocuments(["t"], { version: "v2" }),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(EmbeddingVersionUnavailableError);
    }
    expect(v1.embedDocument).not.toHaveBeenCalled();
    expect(v1.embedQuery).not.toHaveBeenCalled();
    expect(v1.embedDocuments).not.toHaveBeenCalled();
    await expect(port.embedDocument("t")).resolves.toBeDefined();
  });

  it("an unknown version is refused, never answered by v1", async () => {
    const { v1, port } = setup();
    await expect(
      port.embedDocument("t", { version: "v3" as never }),
    ).rejects.toBeInstanceOf(EmbeddingVersionUnavailableError);
    expect(v1.embedDocument).not.toHaveBeenCalled();
  });

  it("no fallback when v2 throws, and v1 errors are not rerouted to v2", async () => {
    const { v1, v2, port } = setup();
    v2.embedQuery.mockRejectedValueOnce(new EmbeddingError("Unavailable"));
    await expect(port.embedQuery("t", { version: "v2" })).rejects.toMatchObject({ kind: "Unavailable" });
    expect(v1.embedQuery).not.toHaveBeenCalled();
    v1.embedDocument.mockRejectedValueOnce(new EmbeddingError("Unavailable"));
    await expect(port.embedDocument("t")).rejects.toMatchObject({ kind: "Unavailable" });
    expect(v2.embedDocument).not.toHaveBeenCalled();
  });

  it("a numeric version is refused (typed callers cannot send it, untyped ones must not reach v1)", async () => {
    const { v1, v2, port } = setup();
    await expect(
      port.embedQuery("t", { version: 2 as unknown as EmbeddingVersion }),
    ).rejects.toBeInstanceOf(EmbeddingVersionUnavailableError);
    await expect(
      port.embedDocuments(["t"], { version: 1 as unknown as EmbeddingVersion }),
    ).rejects.toBeInstanceOf(EmbeddingVersionUnavailableError);
    expect(v1.embedQuery).not.toHaveBeenCalled();
    expect(v2.embedQuery).not.toHaveBeenCalled();
  });

  it("serves the very v1 object it was given (identity) and is not an EmbeddingError", async () => {
    const { v1, port } = setup();
    expect(port.v1).toBe(v1);
    const e = await port.embedDocument("t", { version: "v3" as never }).catch((x) => x);
    expect(e).toBeInstanceOf(EmbeddingVersionUnavailableError);
    expect(e).not.toBeInstanceOf(EmbeddingError);
  });

  it("v2 is null when not configured and set when configured", () => {
    expect(new VersionedEmbeddingPort(createFakeEmbeddingPort(), null).v2).toBeNull();
    expect(setup().port.v2).not.toBeNull();
  });
});
