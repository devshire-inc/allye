import { WaitlistRepository } from "../../../../access/waitlist/waitlist.repository.js";

function build(opts: { exact?: { id: string; status: string } | null; alias?: Array<{ id: string; status: string }> } = {}) {
  const queryRaw = jest.fn(async (..._args: unknown[]) => opts.alias ?? []);
  const prisma = {
    user: { findFirst: jest.fn(async () => opts.exact ?? null) },
    $queryRaw: queryRaw,
  };
  return { repo: new WaitlistRepository(prisma as never), prisma, queryRaw };
}

/** ALY-243.2: registered-user lookup by identity key (ALY-237 alias gap). The SQL itself is proven in the real-DB spec. */
describe("WaitlistRepository.findUserByIdentity", () => {
  it("an exact, non-deleted match wins without the alias query", async () => {
    const { repo, queryRaw } = build({ exact: { id: "u1", status: "active" } });
    expect(await repo.findUserByIdentity("jane@example.com", "jane@example.com")).toEqual({ id: "u1", status: "active" });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("no exact match: a user registered under another alias of the same identity is found (+tag, gmail dots)", async () => {
    const { repo, queryRaw } = build({ alias: [{ id: "u2", status: "active" }] });
    expect(await repo.findUserByIdentity("j.ane+x@gmail.com", "jane@gmail.com")).toEqual({ id: "u2", status: "active" });
    const call = queryRaw.mock.calls[0];
    const parts: string[] = [...(call[0] as unknown as string[])];
    for (const arg of call.slice(1)) if (arg && typeof arg === "object" && "strings" in arg) parts.push(...(arg as { strings: string[] }).strings);
    const text = parts.join("?").replace(/\s+/g, " ");
    expect(text).toContain("LIKE");
    expect(text).toContain("'gmail.com', 'googlemail.com'");
    expect(call.slice(1)).toContain("jane@gmail.com");
    expect(call.slice(1)).toContain("%@gmail.com");
  });

  it("nothing found anywhere: null", async () => {
    const { repo } = build();
    expect(await repo.findUserByIdentity("a@example.com", "a@example.com")).toBeNull();
  });

  it("a deleted exact row is returned only when no alias beats it", async () => {
    const deleted = build({ exact: { id: "u1", status: "deleted" } });
    expect(await deleted.repo.findUserByIdentity("a@example.com", "a@example.com")).toEqual({ id: "u1", status: "deleted" });
    const alias = build({ exact: { id: "u1", status: "deleted" }, alias: [{ id: "u3", status: "active" }] });
    expect(await alias.repo.findUserByIdentity("a@example.com", "a@example.com")).toEqual({ id: "u3", status: "active" });
  });

  it("escapes LIKE wildcards of the domain", async () => {
    const { repo, queryRaw } = build();
    await repo.findUserByIdentity("a@a_b.com", "a@a_b.com");
    expect(queryRaw.mock.calls[0].slice(1)).toContain("%@a\\_b.com");
  });

  it("the exact lookup takes _ and % as letters, not as wildcards (ALY-94)", async () => {
    const findFirst = jest.fn(async () => null);

    await new WaitlistRepository({ user: { findFirst } } as never).findUserByEmail("a_c%d@b.com");

    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: { equals: "a\\_c\\%d@b.com", mode: "insensitive" } } }),
    );
  });
});
