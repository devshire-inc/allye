import { AccountCleanupService } from "../../../../modules/account/account-cleanup.service.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { SupabaseService } from "../../../../access/supabase/supabase.service.js";
import { StorageService } from "../../../../modules/storage/storage.service.js";
import { getUserContext, invalidateUserContext, clearAllUserContext } from "../../../../common/cache/user-context.cache.js";

const USER = "22222222-2222-4222-8222-222222222222";
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "33333333-3333-4333-8333-333333333333";
const EMAIL = "ana.silva@example.com";

describe("AccountCleanupService (ALY-245.4)", () => {
  let logs: jest.SpyInstance[];
  let deleteAuthUser: jest.Mock;
  let removeTenantObjects: jest.Mock;
  let sleep: jest.Mock;
  let service: AccountCleanupService;

  const allLogged = () => JSON.stringify(logs.flatMap((s) => s.mock.calls));
  const eventsOf = (name: string) =>
    logs.flatMap((s) => s.mock.calls).filter((c) => JSON.stringify(c).includes(name));

  beforeEach(() => {
    clearAllUserContext();
    logs = (["logInfo", "logWarn", "logError", "logDebug"] as const).map((m) =>
      jest.spyOn(LoggerService, m).mockImplementation(() => {}),
    );
    deleteAuthUser = jest.fn().mockResolvedValue("deleted");
    removeTenantObjects = jest.fn().mockResolvedValue({ removed: 3, failedBuckets: 0 });
    sleep = jest.fn().mockResolvedValue(undefined);
    service = new AccountCleanupService(
      { deleteAuthUser } as unknown as SupabaseService,
      { removeTenantObjects } as unknown as StorageService,
      sleep,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it("removes the storage of every tenant, deletes the Auth user and answers completed", async () => {
    await expect(service.run({ userId: USER, tenantIds: [T1, T2] })).resolves.toEqual({ status: "completed" });
    expect(removeTenantObjects.mock.calls.map((c) => c[0])).toEqual([T1, T2]);
    expect(deleteAuthUser).toHaveBeenCalledTimes(1);
    expect(deleteAuthUser).toHaveBeenCalledWith(USER);
    expect(sleep).not.toHaveBeenCalled();
    const [msg, ctx] = eventsOf("account_deletion_completed")[0];
    expect(msg).toBe("account_deletion_completed");
    expect(JSON.stringify(ctx)).toContain(USER);
  });

  it("succeeds on the second attempt after one backoff -> completed", async () => {
    deleteAuthUser.mockRejectedValueOnce(new Error("auth.user_delete_failed")).mockResolvedValueOnce("deleted");
    await expect(service.run({ userId: USER, tenantIds: [T1] })).resolves.toEqual({ status: "completed" });
    expect(deleteAuthUser).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(eventsOf("account_deletion_auth_failed")).toHaveLength(0);
  });

  it("an already-gone Auth user counts as success", async () => {
    deleteAuthUser.mockResolvedValue("not_found");
    await expect(service.run({ userId: USER, tenantIds: [] })).resolves.toEqual({ status: "completed" });
  });

  it("three failures -> auth_cleanup_pending and one account_deletion_auth_failed event with only the user id", async () => {
    deleteAuthUser.mockRejectedValue(new Error(`boom for ${EMAIL}`));
    await expect(service.run({ userId: USER, tenantIds: [T1] })).resolves.toEqual({ status: "auth_cleanup_pending" });
    expect(deleteAuthUser).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    const failed = eventsOf("account_deletion_auth_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0][0]).toBe("account_deletion_auth_failed");
    expect(failed[0][1]).toEqual({ user: { id: USER } });
    expect(allLogged()).not.toContain(EMAIL);
    expect(allLogged()).not.toContain("boom");
  });

  it("invalidates the user context even when Auth and storage fail", async () => {
    const { setUserContext } = await import("../../../../common/cache/user-context.cache.js");
    setUserContext(USER, { userId: USER, teamIds: [] });
    expect(getUserContext(USER)).not.toBeNull();
    removeTenantObjects.mockRejectedValue(new Error("x"));
    deleteAuthUser.mockRejectedValue(new Error("y"));
    await service.run({ userId: USER, tenantIds: [T1] });
    expect(getUserContext(USER)).toBeNull();
  });

  it("storage failure (thrown or counted) neither throws nor blocks the Auth step", async () => {
    removeTenantObjects.mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce({ removed: 0, failedBuckets: 1 });
    await expect(service.run({ userId: USER, tenantIds: [T1, T2] })).resolves.toEqual({ status: "completed" });
    expect(deleteAuthUser).toHaveBeenCalledTimes(1);
    expect(allLogged()).toContain(T1);
  });

  it("writes no e-mail address to any log line on the whole path", async () => {
    deleteAuthUser.mockRejectedValueOnce(new Error(`for ${EMAIL}`)).mockResolvedValueOnce("deleted");
    removeTenantObjects.mockRejectedValue(new Error(`for ${EMAIL}`));
    await service.run({ userId: USER, tenantIds: [T1] });
    expect(allLogged()).not.toContain("@");
  });

  it("invalidateUserContext is the cache's own function (smoke)", () => {
    expect(() => invalidateUserContext(USER)).not.toThrow();
  });
});
