import { UsersRepository } from "../../../../../modules/users/infrastructure/users.repository.js";

describe("UsersRepository tx awareness (ALY-243.4 BR-17)", () => {
  const root = { user: { update: jest.fn(), findFirst: jest.fn() } };
  const tx = { user: { update: jest.fn(), findFirst: jest.fn() } };
  const repo = new UsersRepository(root as never);
  beforeEach(() => jest.clearAllMocks());

  it("anonymizeAndDetach(userId, tx) writes through the tx and keeps the anonymized shape", async () => {
    tx.user.update.mockResolvedValue({ id: "u1" });
    await repo.anonymizeAndDetach("u1", tx as never);
    expect(root.user.update).not.toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { email: "deleted-u1@deleted.invalid", name: "Deleted user", updated_at: expect.any(Date) },
    });
  });

  it("anonymizeAndDetach(userId) without tx still uses the root client", async () => {
    root.user.update.mockResolvedValue({ id: "u1" });
    await repo.anonymizeAndDetach("u1");
    expect(root.user.update).toHaveBeenCalledTimes(1);
  });

  it("findDeletedByEmail(email, tx) reads through the tx", async () => {
    tx.user.findFirst.mockResolvedValue({ id: "d1" });
    await expect(repo.findDeletedByEmail("a@b.com", tx as never)).resolves.toEqual({ id: "d1" });
    expect(root.user.findFirst).not.toHaveBeenCalled();
    expect(tx.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { email: { equals: "a@b.com", mode: "insensitive" }, status: "deleted" } }));
  });

  it("findLiveByEmailInsensitive(email, tx) matches case-insensitively and excludes deleted rows", async () => {
    tx.user.findFirst.mockResolvedValue({ id: "u9", status: "inactive" });
    await expect(repo.findLiveByEmail("A@B.com", tx as never)).resolves.toEqual({ id: "u9", status: "inactive" });
    expect(tx.user.findFirst).toHaveBeenCalledWith({
      where: { email: { equals: "A@B.com", mode: "insensitive" }, status: { not: "deleted" } },
      select: { id: true, status: true },
    });
  });

  it("findLiveByEmail takes _ and % as letters, not as wildcards", async () => {
    tx.user.findFirst.mockResolvedValue(null);
    await repo.findLiveByEmail("a_c%d@b.com", tx as never);
    expect(tx.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: { equals: "a\\_c\\%d@b.com", mode: "insensitive" }, status: { not: "deleted" } } }),
    );
  });

  it("activateAdopted(userId, name, tx) sets status active and the name through the tx", async () => {
    tx.user.update.mockResolvedValue({ id: "u9" });
    await repo.activateAdopted("u9", "New Name", tx as never);
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "u9" },
      data: { status: "active", name: "New Name", updated_at: expect.any(Date) },
    });
  });

  it("findLiveById(id) matches by id excluding deleted rows", async () => {
    root.user.findFirst.mockResolvedValue({ id: "u1", status: "suspended" });
    await expect(repo.findLiveById("u1")).resolves.toEqual({ id: "u1", status: "suspended" });
    expect(root.user.findFirst).toHaveBeenCalledWith({ where: { id: "u1", status: { not: "deleted" } }, select: { id: true, status: true } });
  });
});
