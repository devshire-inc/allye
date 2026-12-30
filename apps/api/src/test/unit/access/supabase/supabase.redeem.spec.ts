import { ConfigService } from "@nestjs/config";

const mockAdminAuth = {
  admin: {
    listUsers: jest.fn(),
    createUser: jest.fn(),
  },
};
const mockClient = (auth: unknown) => ({ auth });

jest.mock("@supabase/supabase-js", () => ({
  createClient: jest.fn().mockImplementation((_url: string, key: string) => mockClient(key === "service-role-key" ? mockAdminAuth : {})),
}));
jest.mock("../../../../config/environments.js", () => ({ getFrontendUrl: jest.fn().mockReturnValue("https://app.test.com") }));
jest.mock("../../../../common/logging/logger.service.js", () => ({
  LoggerService: { logInfo: jest.fn(), logWarn: jest.fn(), logError: jest.fn() },
}));

import { LoggerService } from "../../../../common/logging/logger.service.js";
import { SupabaseService } from "../../../../access/supabase/supabase.service.js";

const user = (id: string, email: string | null) => ({ id, email });
const page = (users: Array<{ id: string; email: string | null }>) => ({ data: { users }, error: null });

describe("SupabaseService gated-access additions (ALY-243.4)", () => {
  let service: SupabaseService;
  beforeEach(() => {
    jest.clearAllMocks();
    const config = {
      get: (k: string) => ({ SUPABASE_URL: "https://t.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role-key", SUPABASE_ANON_KEY: "anon" })[k],
    } as unknown as ConfigService;
    service = new SupabaseService(config);
  });

  describe("findUserIdByEmail", () => {
    it("returns the id of the exact case-insensitive match", async () => {
      mockAdminAuth.admin.listUsers.mockResolvedValueOnce(page([user("a", "other@x.com"), user("b", "Jane@Example.com")]));
      await expect(service.findUserIdByEmail("jane@example.com")).resolves.toBe("b");
      expect(mockAdminAuth.admin.listUsers).toHaveBeenCalledWith({ page: 1, perPage: 1000 });
    });

    it("does not match a different address that merely contains the email", async () => {
      mockAdminAuth.admin.listUsers.mockResolvedValueOnce(page([user("a", "xjane@example.com"), user("b", "jane@example.com.br")]));
      await expect(service.findUserIdByEmail("jane@example.com")).resolves.toBeNull();
    });

    it("walks pages until a short page and finds a user on a later page", async () => {
      const full = Array.from({ length: 1000 }, (_, i) => user(`u${i}`, `n${i}@x.com`));
      mockAdminAuth.admin.listUsers
        .mockResolvedValueOnce(page(full))
        .mockResolvedValueOnce(page([user("late", "jane@example.com")]));
      await expect(service.findUserIdByEmail("jane@example.com")).resolves.toBe("late");
      expect(mockAdminAuth.admin.listUsers).toHaveBeenNthCalledWith(2, { page: 2, perPage: 1000 });
    });

    it("returns null after the last short page", async () => {
      mockAdminAuth.admin.listUsers.mockResolvedValueOnce(page([user("a", "a@x.com")]));
      await expect(service.findUserIdByEmail("jane@example.com")).resolves.toBeNull();
      expect(mockAdminAuth.admin.listUsers).toHaveBeenCalledTimes(1);
    });

    it("fails loudly (never null) when the admin API errors, with no provider text or email in the log", async () => {
      mockAdminAuth.admin.listUsers.mockResolvedValueOnce({ data: { users: [] }, error: { status: 503, message: "secret jane@example.com" } });
      await expect(service.findUserIdByEmail("jane@example.com")).rejects.toThrow("auth.user_lookup_failed");
      expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).not.toMatch(/jane@example|secret/);
    });

    it("fails loudly when the user directory is larger than the scan limit instead of guessing", async () => {
      const full = Array.from({ length: 1000 }, (_, i) => user(`u${i}`, `n${i}@x.com`));
      mockAdminAuth.admin.listUsers.mockResolvedValue(page(full));
      await expect(service.findUserIdByEmail("jane@example.com")).rejects.toThrow("auth.user_lookup_too_large");
      mockAdminAuth.admin.listUsers.mockReset();
    });

    it("rejects an empty email without calling GoTrue", async () => {
      await expect(service.findUserIdByEmail("  ")).rejects.toThrow();
      expect(mockAdminAuth.admin.listUsers).not.toHaveBeenCalled();
    });
  });

  describe("createConfirmedUser", () => {
    it("creates a confirmed user with the password and name metadata and returns only the id", async () => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: { user: { id: "new-id", email: "x" } }, error: null });
      await expect(service.createConfirmedUser({ email: "a@b.com", password: "pw12345678", name: "Al" })).resolves.toEqual({ id: "new-id" });
      expect(mockAdminAuth.admin.createUser).toHaveBeenCalledWith({
        email: "a@b.com",
        password: "pw12345678",
        email_confirm: true,
        user_metadata: { name: "Al" },
      });
    });

    it("passes an explicit id when given (D-103)", async () => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: { user: { id: "fixed" } }, error: null });
      await service.createConfirmedUser({ email: "a@b.com", password: "pw12345678", name: "Al", id: "fixed" });
      expect(mockAdminAuth.admin.createUser).toHaveBeenCalledWith(expect.objectContaining({ id: "fixed" }));
    });

    it("throws a generic error and never logs the password or the provider text", async () => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: null, error: { status: 422, message: "pw12345678 leaked" } });
      await expect(service.createConfirmedUser({ email: "a@b.com", password: "pw12345678", name: "Al" })).rejects.toThrow("auth.user_create_failed");
      const logged = JSON.stringify([...(LoggerService.logError as jest.Mock).mock.calls, ...(LoggerService.logInfo as jest.Mock).mock.calls]);
      expect(logged).not.toMatch(/pw12345678|leaked|a@b\.com/);
    });

    it("throws when GoTrue answers without an id", async () => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: { user: null }, error: null });
      await expect(service.createConfirmedUser({ email: "a@b.com", password: "pw12345678", name: "Al" })).rejects.toThrow("auth.user_create_failed");
    });
  });
});
