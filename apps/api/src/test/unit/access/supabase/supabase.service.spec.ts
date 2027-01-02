import { ConfigService } from "@nestjs/config";

/* ─── external mocks ─────────────────────────────────────────── */

const mockPublicAuth = {
  signUp: jest.fn(),
  getUser: jest.fn(),
  resetPasswordForEmail: jest.fn(),
  verifyOtp: jest.fn(),
  refreshSession: jest.fn(),
  setSession: jest.fn(),
  mfa: { enroll: jest.fn(), challengeAndVerify: jest.fn() },
};

const mockAdminAuth = {
  getUser: jest.fn(),
  admin: {
    createUser: jest.fn(),
    inviteUserByEmail: jest.fn(),
    updateUserById: jest.fn(),
    generateLink: jest.fn(),
    getUserById: jest.fn(),
    deleteUser: jest.fn(),
    signOut: jest.fn(),
    mfa: {
      listFactors: jest.fn(),
      deleteFactor: jest.fn(),
    },
  },
};

const mockPublicClient = { auth: mockPublicAuth };
/** A client of its own with the secret key: the only one that may sign in with a password. */
const mockPasswordAuth = { signInWithPassword: jest.fn() };
const mockAdminClient = { auth: mockAdminAuth };

jest.mock("@supabase/supabase-js", () => ({
  createClient: jest.fn().mockImplementation((_url: string, key: string, options?: { auth?: { detectSessionInUrl?: boolean; persistSession?: boolean } }) => {
    if (key === "service-role-key" && options?.auth?.detectSessionInUrl === false && options.auth.persistSession === false) return { auth: mockPasswordAuth };
    // service role key → admin client, anon key → public client
    if (key === "service-role-key") return mockAdminClient;
    return mockPublicClient;
  }),
}));

jest.mock("../../../../config/environments.js", () => ({
  getFrontendUrl: jest.fn().mockReturnValue("https://app.test.com"),
}));

jest.mock("../../../../common/logging/logger.service.js", () => ({
  LoggerService: {
    logInfo: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn(),
  },
}));

import { runWithClientIp } from "../../../../common/client-ip/client-ip.context.js";
import { createClient } from "@supabase/supabase-js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { SupabaseService, ProviderAddressTakenError } from "../../../../access/supabase/supabase.service.js";

describe("SupabaseService", () => {
  let service: SupabaseService;

  beforeEach(() => {
    jest.clearAllMocks();

    const configService = {
      get: jest.fn().mockImplementation((key: string) => {
        const map: Record<string, string> = {
          SUPABASE_URL: "https://test.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
          SUPABASE_ANON_KEY: "anon-key",
        };
        return map[key];
      }),
    } as unknown as ConfigService;

    service = new SupabaseService(configService);
  });

  // ─── constructor ──────────────────────────────────────────

  describe("constructor", () => {
    it("should throw when SUPABASE_URL is missing", () => {
      const configService = {
        get: jest.fn().mockReturnValue(undefined),
      } as unknown as ConfigService;

      expect(() => new SupabaseService(configService)).toThrow(
        "SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY are required",
      );
    });
  });

  describe("forwarded ip fetch (AC-04)", () => {
    const IP = "203.0.113.7";
    const originalFetch = globalThis.fetch;
    let stub: jest.Mock;

    beforeEach(() => {
      stub = jest.fn().mockResolvedValue(new Response("ok"));
      globalThis.fetch = stub as unknown as typeof fetch;
    });
    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    function wrappedFetches(): Array<typeof fetch> {
      const calls = (createClient as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls.map((c) => c[1]).sort()).toEqual(["anon-key", "service-role-key"]);
      return calls.map((c) => {
        expect(typeof c[2].global.fetch).toBe("function");
        expect(c[2].auth).toEqual({ autoRefreshToken: false, persistSession: false });
        return c[2].global.fetch as typeof fetch;
      });
    }

    it("sends sb-forwarded-for from both clients inside a request", async () => {
      for (const f of wrappedFetches()) {
        stub.mockClear();
        await new Promise<void>((resolve, reject) => {
          runWithClientIp(IP, () => {
            f("https://test.supabase.co/auth/v1/user", { headers: { apikey: "k" } }).then(
              () => resolve(),
              reject,
            );
          });
        });
        const headers = new Headers((stub.mock.calls[0][1] as RequestInit).headers);
        expect(headers.get("sb-forwarded-for")).toBe(IP);
        expect(headers.get("apikey")).toBe("k");
      }
    });

    it("sends no sb-forwarded-for from either client outside a request", async () => {
      for (const f of wrappedFetches()) {
        stub.mockClear();
        await f("https://test.supabase.co/auth/v1/user", { headers: { apikey: "k" } });
        const headers = new Headers((stub.mock.calls[0][1] as RequestInit).headers);
        expect(headers.has("sb-forwarded-for")).toBe(false);
      }
    });
  });

  // ─── createUser ───────────────────────────────────────────

  describe("createUser", () => {
    it("should sign up user via public client and return user", async () => {
      const user = { id: "u1", email: "a@b.com", identities: [{ id: "i1" }] };
      mockPublicAuth.signUp.mockResolvedValue({ data: { user }, error: null });

      const result = await service.createUser("a@b.com", "pass", { name: "Alice" });

      expect(mockPublicAuth.signUp).toHaveBeenCalledWith({
        email: "a@b.com",
        password: "pass",
        options: {
          data: { name: "Alice" },
          emailRedirectTo: "https://app.test.com/verify-email",
        },
      });
      expect(result).toEqual(user);
    });

    it("should throw ConflictException when email already exists (identities empty)", async () => {
      const user = { id: "u1", email: "a@b.com", identities: [] };
      mockPublicAuth.signUp.mockResolvedValue({ data: { user }, error: null });

      await expect(
        service.createUser("a@b.com", "pass", { name: "Alice" }),
      ).rejects.toThrow("users.email_already_exists");
    });

    it("should throw when supabase returns error", async () => {
      mockPublicAuth.signUp.mockResolvedValue({
        data: { user: null },
        error: { message: "Email taken" },
      });

      await expect(
        service.createUser("a@b.com", "pass", { name: "Alice" }),
      ).rejects.toThrow("Supabase Auth error: Email taken");
    });
  });

  // ─── createLinkTarget / createPendingUser (ALY-225.3) ─────

  describe("createLinkTarget", () => {
    const secretLink = {
      action_link: "https://proj.supabase.co/auth/v1/verify?token=SECRET",
      hashed_token: "SECRET",
      email_otp: "123456",
    };

    it("returns only the user id and discards action_link and hashed_token", async () => {
      mockAdminAuth.admin.generateLink.mockResolvedValue({
        data: { properties: secretLink, user: { id: "u9", email: "a@b.com" } },
        error: null,
      });

      const result = await service.createLinkTarget("invite", "a@b.com", { data: { name: "Alice" } });

      expect(result).toEqual({ userId: "u9" });
      expect(JSON.stringify(result)).not.toMatch(/SECRET|supabase|123456/);
      expect(mockAdminAuth.admin.generateLink).toHaveBeenCalledWith({
        type: "invite",
        email: "a@b.com",
        options: { data: { name: "Alice" } },
      });
    });

    it("supports recovery and signup types", async () => {
      mockAdminAuth.admin.generateLink.mockResolvedValue({
        data: { properties: secretLink, user: { id: "u1" } },
        error: null,
      });
      await expect(service.createLinkTarget("recovery", "a@b.com")).resolves.toEqual({ userId: "u1" });
      await expect(service.createLinkTarget("signup", "a@b.com")).resolves.toEqual({ userId: "u1" });
      expect(mockAdminAuth.admin.generateLink).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "signup", password: expect.any(String) }),
      );
    });

    it("throws a message free of provider text and the secrets when GoTrue fails", async () => {
      mockAdminAuth.admin.generateLink.mockResolvedValue({
        data: { properties: null, user: null },
        error: { message: "boom https://proj.supabase.co", status: 422 },
      });

      const failure = await service.createLinkTarget("invite", "a@b.com").catch((e) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).not.toMatch(/supabase|boom/i);
    });
  });

  describe("isEmailConfirmed (ALY-225.4)", () => {
    it("is true when GoTrue reports email_confirmed_at and false when it does not", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValueOnce({
        data: { user: { id: "u1", email_confirmed_at: "2026-01-01T00:00:00Z" } },
        error: null,
      });
      await expect(service.isEmailConfirmed("u1")).resolves.toBe(true);
      expect(mockAdminAuth.admin.getUserById).toHaveBeenCalledWith("u1");

      mockAdminAuth.admin.getUserById.mockResolvedValueOnce({ data: { user: { id: "u1" } }, error: null });
      await expect(service.isEmailConfirmed("u1")).resolves.toBe(false);
    });

    it("fails closed with a message free of provider text when the lookup fails", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValueOnce({
        data: { user: null },
        error: { message: "boom https://proj.supabase.co", status: 500 },
      });
      const failure = await service.isEmailConfirmed("u1").catch((e) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).not.toMatch(/supabase|boom/i);
    });
  });

  describe("getAuthMethods (ALY-249.1)", () => {
    const withIdentities = (identities: unknown) =>
      mockAdminAuth.admin.getUserById.mockResolvedValueOnce({ data: { user: { id: "u1", identities } }, error: null });
    const id = (provider: string) => ({ provider, identity_id: "iid", id: "pid", identity_data: { email: "x@y.z" } });

    it.each([
      ["email only", [id("email")], { hasPassword: true, providers: [] }],
      ["google only", [id("google")], { hasPassword: false, providers: ["google"] }],
      ["github only", [id("github")], { hasPassword: false, providers: ["github"] }],
      ["google and github in order", [id("github"), id("google")], { hasPassword: false, providers: ["google", "github"] }],
      ["email and google", [id("email"), id("google")], { hasPassword: true, providers: ["google"] }],
      ["unknown provider only", [id("gitlab")], { hasPassword: false, providers: [] }],
      ["duplicate identities", [id("google"), id("google"), id("github"), id("github")], { hasPassword: false, providers: ["google", "github"] }],
    ])("%s", async (_name, identities, expected) => {
      withIdentities(identities);
      await expect(service.getAuthMethods("u1")).resolves.toStrictEqual(expected);
      expect(mockAdminAuth.admin.getUserById).toHaveBeenCalledWith("u1");
    });

    it("treats missing identities as none", async () => {
      withIdentities(undefined);
      await expect(service.getAuthMethods("u1")).resolves.toStrictEqual({ hasPassword: false, providers: [] });
    });

    it("throws a code-only error and logs no email on lookup error", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValueOnce({
        data: { user: null },
        error: { message: "boom a@b.com https://proj.supabase.co", status: 500 },
      });
      const failure = await service.getAuthMethods("u1").catch((e) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe("auth.user_lookup_failed");
    });

    it("throws the same code-only error when the user is missing", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValueOnce({ data: { user: null }, error: null });
      await expect(service.getAuthMethods("u1")).rejects.toThrow("auth.user_lookup_failed");
    });
  });

  describe("createPendingUser", () => {
    it("creates the unconfirmed user with the given id and sends no invite", async () => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: { user: { id: "fixed" } }, error: null });

      await expect(service.createPendingUser("a@b.com", { name: "Al" }, "fixed")).resolves.toEqual({ id: "fixed" });
      expect(mockAdminAuth.admin.createUser).toHaveBeenCalledWith({
        id: "fixed",
        email: "a@b.com",
        email_confirm: false,
        user_metadata: { name: "Al" },
      });
      expect(mockAdminAuth.admin.inviteUserByEmail).not.toHaveBeenCalled();
    });

    it.each(["email_exists", "user_already_exists"])("ALY-94 D-11: %s is told apart from other failures", async (code) => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: { user: null }, error: { status: 422, code } });

      await expect(service.createPendingUser("a@b.com", { name: "Al" })).rejects.toBeInstanceOf(ProviderAddressTakenError);
    });

    it("ALY-94 D-11: another failure is not \"address taken\"", async () => {
      mockAdminAuth.admin.createUser.mockResolvedValue({ data: { user: null }, error: { status: 500 } });

      const failure = await service.createPendingUser("a@b.com", { name: "Al" }).catch((e) => e);

      expect(failure).not.toBeInstanceOf(ProviderAddressTakenError);
      expect(failure.message).toBe("auth.link_target_failed");
    });
  });

  describe("findAuthUser (ALY-94 D-10)", () => {
    it("returns when the account was created", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({ data: { user: { created_at: "2026-01-01T00:00:00Z" } }, error: null });

      await expect(service.findAuthUser("u1")).resolves.toEqual({ createdAt: new Date("2026-01-01T00:00:00Z") });
    });

    it.each([{ status: 404 }, { code: "user_not_found" }])("is null only for a missing account: %j", async (error) => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({ data: { user: null }, error });

      await expect(service.findAuthUser("u1")).resolves.toBeNull();
    });

    it("throws when the provider does not answer", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({ data: { user: null }, error: { status: 500, message: "a@b.com" } });

      await expect(service.findAuthUser("u1")).rejects.toThrow("auth.user_lookup_failed");
    });
  });

  // ─── getUserById ──────────────────────────────────────────

  describe("getUserById", () => {
    it("should return user when IDs match", async () => {
      const user = { id: "u1", email: "a@b.com" };
      mockPublicAuth.getUser.mockResolvedValue({
        data: { user },
        error: null,
      });

      const result = await service.getUserById("u1");

      expect(result).toEqual(user);
    });

    it("should throw when getUser returns error", async () => {
      mockPublicAuth.getUser.mockResolvedValue({
        data: { user: null },
        error: { message: "Invalid JWT" },
      });

      await expect(service.getUserById("u1")).rejects.toThrow(
        "Supabase getUser error: Invalid JWT",
      );
    });

    it("should throw when user ID does not match requested ID", async () => {
      mockPublicAuth.getUser.mockResolvedValue({
        data: { user: { id: "other-id" } },
        error: null,
      });

      await expect(service.getUserById("u1")).rejects.toThrow(
        "Unauthorized: Can only get current user info",
      );
    });
  });

  // ─── signInWithPassword ──────────────────────────────────

  describe("signInWithPassword", () => {
    it("should return full auth data on success", async () => {
      const data = { user: { id: "u1" }, session: { access_token: "tok" } };
      mockPasswordAuth.signInWithPassword.mockResolvedValue({ data, error: null });

      const result = await service.signInWithPassword("a@b.com", "pass");

      expect(mockPasswordAuth.signInWithPassword).toHaveBeenCalledWith({
        email: "a@b.com",
        password: "pass",
      });
      expect(result).toEqual(data);
    });

    it("uses a new client with the secret key for each call, never a shared one (ALY-377)", async () => {
      mockPasswordAuth.signInWithPassword.mockResolvedValue({ data: { user: { id: "u1" }, session: {} }, error: null });
      (createClient as jest.Mock).mockClear();
      await service.signInWithPassword("a@b.com", "pass");
      await service.verifyPassword("a@b.com", "pass");
      expect((createClient as jest.Mock).mock.calls.map(([, key, options]) => [key, options.auth])).toEqual(
        Array(2).fill(["service-role-key", { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }]),
      );
    });

    it("should throw when signIn fails", async () => {
      mockPasswordAuth.signInWithPassword.mockResolvedValue({
        data: null,
        error: { message: "Invalid credentials" },
      });

      await expect(
        service.signInWithPassword("a@b.com", "wrong"),
      ).rejects.toThrow("Supabase signIn error: Invalid credentials");
    });

    it("should preserve status and code and classify credential rejections", async () => {
      const { SupabaseSignInError, isCredentialRejection } = await import("../../../../access/supabase/supabase.service.js");
      mockPasswordAuth.signInWithPassword.mockResolvedValue({
        data: null,
        error: { message: "Invalid login credentials", status: 400, code: "invalid_credentials" },
      });
      const err = await service.signInWithPassword("a@b.com", "wrong").catch((e) => e);
      expect(err).toBeInstanceOf(SupabaseSignInError);
      expect(err).toMatchObject({ status: 400, code: "invalid_credentials" });
      expect(isCredentialRejection(err)).toBe(true);
      expect(isCredentialRejection(new SupabaseSignInError("x", 503, undefined))).toBe(false);
      expect(isCredentialRejection(new SupabaseSignInError("x", 400, "email_not_confirmed"))).toBe(false);
      expect(isCredentialRejection(new Error("Invalid login credentials"))).toBe(false);
    });
  });

  describe("GoTrue 429 (ALY-226 AC-05)", () => {
    const limited = { message: "rate limited", status: 429, code: "over_request_rate_limit" };

    it("signInWithPassword maps 429 to AuthBoundaryError, not a credential rejection", async () => {
      const { SupabaseSignInError, isCredentialRejection } = await import("../../../../access/supabase/supabase.service.js");
      const { AuthBoundaryError } = await import("../../../../common/http/auth-boundary-error.js");
      mockPasswordAuth.signInWithPassword.mockResolvedValue({ data: null, error: limited });
      const err = await service.signInWithPassword("a@b.com", "pass").catch((e) => e);
      expect(err).toBeInstanceOf(AuthBoundaryError);
      expect(err).not.toBeInstanceOf(SupabaseSignInError);
      expect(isCredentialRejection(err)).toBe(false);
    });

    it("createUser (no outer re-wrap) propagates AuthBoundaryError", async () => {
      const { AuthBoundaryError } = await import("../../../../common/http/auth-boundary-error.js");
      mockPublicAuth.signUp.mockResolvedValue({ data: null, error: limited });
      await expect(service.createUser("a@b.com", "p", { name: "n" })).rejects.toBeInstanceOf(AuthBoundaryError);
    });

    it.each([
      ["resetPasswordForEmail", () => mockPublicAuth.resetPasswordForEmail, (s: SupabaseService) => s.resetPasswordForEmail("a@b.com")],
      ["updateUserPassword", () => mockAdminAuth.admin.updateUserById, (s: SupabaseService) => s.updateUserPassword("u1", "pw")],
      ["confirmUserEmail", () => mockAdminAuth.admin.updateUserById, (s: SupabaseService) => s.confirmUserEmail("u1")],
      ["updateUserProfile", () => mockAdminAuth.admin.updateUserById, (s: SupabaseService) => s.updateUserProfile("u1", { name: "n" })],
      ["deleteUser", () => mockAdminAuth.admin.getUserById, (s: SupabaseService) => s.deleteUser("u1")],
      ["listMfaFactors", () => mockAdminAuth.admin.mfa.listFactors, (s: SupabaseService) => s.listMfaFactors("u1")],
      ["deleteMfaFactor", () => mockAdminAuth.admin.mfa.deleteFactor, (s: SupabaseService) => s.deleteMfaFactor("u1", "f1")],
      ["findAuthUser", () => mockAdminAuth.admin.getUserById, (s: SupabaseService) => s.findAuthUser("u1")],
    ])("%s keeps the AuthBoundaryError through its outer catch", async (_n, mockFn, call) => {
      const { AuthBoundaryError } = await import("../../../../common/http/auth-boundary-error.js");
      mockFn().mockResolvedValue({ data: { user: { id: "u1" } }, error: limited });
      await expect(call(service)).rejects.toBeInstanceOf(AuthBoundaryError);
    });

    it("non-429 errors keep the original wrapped messages", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({ data: null, error: { message: "boom", status: 500 } });
      await expect(service.updateUserPassword("u1", "pw")).rejects.toThrow(
        "SupabaseService.updateUserPassword failed: Failed to update user password via admin API: boom",
      );
    });
  });

  describe("GoTrue 429 on lenient methods (ALY-226 AC-05)", () => {
    const limited = { message: "rate limited", status: 429 };

    it("verifyPassword throws AuthBoundaryError on 429 but still returns false on a rejection", async () => {
      const { AuthBoundaryError } = await import("../../../../common/http/auth-boundary-error.js");
      mockPasswordAuth.signInWithPassword.mockResolvedValue({ data: null, error: limited });
      await expect(service.verifyPassword("a@b.com", "p")).rejects.toBeInstanceOf(AuthBoundaryError);
      mockPasswordAuth.signInWithPassword.mockResolvedValue({ data: null, error: { message: "bad", status: 400 } });
      await expect(service.verifyPassword("a@b.com", "p")).resolves.toBe(false);
    });
  });

  // ─── resetPasswordForEmail ────────────────────────────────

  describe("resetPasswordForEmail", () => {
    it("should return true on success", async () => {
      mockPublicAuth.resetPasswordForEmail.mockResolvedValue({ error: null });

      const result = await service.resetPasswordForEmail("a@b.com");

      expect(mockPublicAuth.resetPasswordForEmail).toHaveBeenCalledWith(
        "a@b.com",
        { redirectTo: "https://app.test.com/reset-password" },
      );
      expect(result).toBe(true);
    });

    it("should throw with context when supabase returns error", async () => {
      mockPublicAuth.resetPasswordForEmail.mockResolvedValue({
        error: { message: "Rate limited" },
      });

      await expect(
        service.resetPasswordForEmail("a@b.com"),
      ).rejects.toThrow("SupabaseService.resetPasswordForEmail failed");
    });

    it("should wrap non-Error throws", async () => {
      mockPublicAuth.resetPasswordForEmail.mockRejectedValue("string error");

      await expect(
        service.resetPasswordForEmail("a@b.com"),
      ).rejects.toThrow("SupabaseService.resetPasswordForEmail failed with unknown error");
    });
  });

  // ─── verifyPassword ──────────────────────────────────────

  describe("verifyPassword", () => {
    it("should return true when signIn succeeds", async () => {
      mockPasswordAuth.signInWithPassword.mockResolvedValue({ error: null });

      const result = await service.verifyPassword("a@b.com", "pass");

      expect(result).toBe(true);
    });

    it("should return false when signIn returns error", async () => {
      mockPasswordAuth.signInWithPassword.mockResolvedValue({
        error: { message: "Invalid" },
      });

      const result = await service.verifyPassword("a@b.com", "wrong");

      expect(result).toBe(false);
    });

    it("should return false when signIn throws", async () => {
      mockPasswordAuth.signInWithPassword.mockRejectedValue(new Error("Network"));

      const result = await service.verifyPassword("a@b.com", "pass");

      expect(result).toBe(false);
    });
  });

  // ─── updateUserPassword ──────────────────────────────────

  describe("updateUserPassword", () => {
    it("should update password and return true", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({
        data: {},
        error: null,
      });

      const result = await service.updateUserPassword("u1", "new-pass");

      expect(mockAdminAuth.admin.updateUserById).toHaveBeenCalledWith("u1", {
        password: "new-pass",
      });
      expect(result).toBe(true);
    });

    it("should throw with context when admin API fails", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({
        error: { message: "Weak" },
      });

      await expect(
        service.updateUserPassword("u1", "123"),
      ).rejects.toThrow("SupabaseService.updateUserPassword failed");
    });

    it("should wrap non-Error throws", async () => {
      mockAdminAuth.admin.updateUserById.mockRejectedValue("kaboom");

      await expect(
        service.updateUserPassword("u1", "pass"),
      ).rejects.toThrow("SupabaseService.updateUserPassword failed with unknown error for user u1");
    });
  });

  // ─── confirmUserEmail ────────────────────────────────────

  describe("confirmUserEmail", () => {
    it("should confirm email and return true", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({
        data: {},
        error: null,
      });

      const result = await service.confirmUserEmail("u1");

      expect(mockAdminAuth.admin.updateUserById).toHaveBeenCalledWith("u1", {
        email_confirm: true,
      });
      expect(result).toBe(true);
    });

    it("should throw with context on failure", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({
        error: { message: "Not found" },
      });

      await expect(service.confirmUserEmail("u1")).rejects.toThrow(
        "SupabaseService.confirmUserEmail failed",
      );
    });

    it("should wrap non-Error throws", async () => {
      mockAdminAuth.admin.updateUserById.mockRejectedValue(42);

      await expect(service.confirmUserEmail("u1")).rejects.toThrow(
        "SupabaseService.confirmUserEmail failed with unknown error for user u1",
      );
    });
  });

  // ─── listMfaFactors ──────────────────────────────────────

  describe("listMfaFactors", () => {
    it("should return MFA factors data", async () => {
      const factors = { totp: [{ id: "f1" }] };
      mockAdminAuth.admin.mfa.listFactors.mockResolvedValue({
        data: factors,
        error: null,
      });

      const result = await service.listMfaFactors("u1");

      expect(mockAdminAuth.admin.mfa.listFactors).toHaveBeenCalledWith({ userId: "u1" });
      expect(result).toEqual(factors);
    });

    it("should throw when listFactors returns error", async () => {
      mockAdminAuth.admin.mfa.listFactors.mockResolvedValue({
        data: null,
        error: { message: "Not found" },
      });

      await expect(service.listMfaFactors("u1")).rejects.toThrow(
        "Supabase listMfaFactors error: Not found",
      );
    });
  });

  // ─── deleteMfaFactor ─────────────────────────────────────

  describe("deleteMfaFactor", () => {
    it("should delete factor successfully", async () => {
      mockAdminAuth.admin.mfa.deleteFactor.mockResolvedValue({ error: null });

      await service.deleteMfaFactor("u1", "f1");

      expect(mockAdminAuth.admin.mfa.deleteFactor).toHaveBeenCalledWith({
        id: "f1",
        userId: "u1",
      });
    });

    it("should throw when deleteFactor returns error", async () => {
      mockAdminAuth.admin.mfa.deleteFactor.mockResolvedValue({
        error: { message: "Not found" },
      });

      await expect(service.deleteMfaFactor("u1", "f1")).rejects.toThrow(
        "Supabase deleteMfaFactor error: Not found",
      );
    });
  });

  // ─── validateSupabaseTokenAndGetAal ──────────────────────

  describe("validateSupabaseTokenAndGetAal", () => {
    const makeJwt = (payload: object) => {
      const base64 = Buffer.from(JSON.stringify(payload)).toString("base64");
      return `header.${base64}.signature`;
    };

    it("should return userId, email, and aal from token", async () => {
      const user = { id: "u1", email: "a@b.com" };
      mockAdminAuth.getUser.mockResolvedValue({
        data: { user },
        error: null,
      });

      const token = makeJwt({ aal: "aal2", sub: "u1" });
      const result = await service.validateSupabaseTokenAndGetAal(token);

      expect(result).toEqual({ userId: "u1", email: "a@b.com", aal: "aal2" });
    });

    it("exposes the provider and email confirmation of the validated user (ALY-247.5)", async () => {
      mockAdminAuth.getUser.mockResolvedValue({
        data: { user: { id: "u1", email: "a@b.com", email_confirmed_at: "2026-01-01T00:00:00Z", app_metadata: { provider: "github" } } },
        error: null,
      });
      const result = await service.validateSupabaseTokenAndGetAal(makeJwt({ aal: "aal1", sub: "u1" }));
      expect(result).toEqual({ userId: "u1", email: "a@b.com", aal: "aal1", provider: "github", emailConfirmed: true });
    });

    it("should return the amr entries of the validated token", async () => {
      const user = { id: "u1", email: "a@b.com" };
      mockAdminAuth.getUser.mockResolvedValue({
        data: { user },
        error: null,
      });
      const amr = [
        { method: "password", timestamp: 1_800_000_000 },
        { method: "totp", timestamp: 1_800_000_100 },
      ];

      const token = makeJwt({ aal: "aal2", sub: "u1", amr });
      const result = await service.validateSupabaseTokenAndGetAal(token);

      expect(mockAdminAuth.getUser).toHaveBeenCalledWith(token);
      expect(result).toEqual({ userId: "u1", email: "a@b.com", aal: "aal2", amr });
    });

    it("should omit amr when the token has none or it is not an array", async () => {
      const user = { id: "u1", email: "a@b.com" };
      mockAdminAuth.getUser.mockResolvedValue({
        data: { user },
        error: null,
      });

      const withoutAmr = await service.validateSupabaseTokenAndGetAal(makeJwt({ aal: "aal2", sub: "u1" }));
      const withObjectAmr = await service.validateSupabaseTokenAndGetAal(
        makeJwt({ aal: "aal2", sub: "u1", amr: { method: "totp", timestamp: 1_800_000_000 } }),
      );

      expect(withoutAmr).not.toHaveProperty("amr");
      expect(withObjectAmr).not.toHaveProperty("amr");
      expect(withObjectAmr).toEqual({ userId: "u1", email: "a@b.com", aal: "aal2" });
    });

    it("should default aal to aal1 when not in token", async () => {
      const user = { id: "u1", email: "a@b.com" };
      mockAdminAuth.getUser.mockResolvedValue({
        data: { user },
        error: null,
      });

      const token = makeJwt({ sub: "u1" });
      const result = await service.validateSupabaseTokenAndGetAal(token);

      expect(result.aal).toBe("aal1");
    });

    it("should throw when token is invalid", async () => {
      mockAdminAuth.getUser.mockResolvedValue({
        data: { user: null },
        error: { message: "invalid signature" },
      });
      // well formed, with every claim a sign-in would want: only the provider's refusal stands in the way (AC-01)
      const forged = makeJwt({ sub: "u1", email: "a@b.com", aal: "aal2", amr: [{ method: "oauth", timestamp: 1 }] });

      await expect(service.validateSupabaseTokenAndGetAal(forged)).rejects.toThrow("Invalid Supabase token");
    });
  });

  // ─── updateUserProfile ───────────────────────────────────

  describe("updateUserProfile", () => {
    it("should update user metadata and return true", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({
        data: {},
        error: null,
      });

      const result = await service.updateUserProfile("u1", { name: "Bob" });

      expect(mockAdminAuth.admin.updateUserById).toHaveBeenCalledWith("u1", {
        user_metadata: { name: "Bob" },
      });
      expect(result).toBe(true);
    });

    it("should throw with context on failure", async () => {
      mockAdminAuth.admin.updateUserById.mockResolvedValue({
        error: { message: "DB error" },
      });

      await expect(
        service.updateUserProfile("u1", { name: "Bob" }),
      ).rejects.toThrow("SupabaseService.updateUserProfile failed");
    });

    it("should wrap non-Error throws", async () => {
      mockAdminAuth.admin.updateUserById.mockRejectedValue(null);

      await expect(
        service.updateUserProfile("u1", { name: "Bob" }),
      ).rejects.toThrow("SupabaseService.updateUserProfile failed with unknown error for user u1");
    });
  });

  // ─── revokeAllSessions (ALY-225.5) ──────────────────────────

  describe("revokeAllSessions", () => {
    beforeEach(() => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({ data: { user: { id: "u1", email: "a@b.c" } }, error: null });
      mockAdminAuth.admin.generateLink.mockResolvedValue({ data: { properties: { hashed_token: "hh" }, user: { id: "u1" } }, error: null });
      mockPublicAuth.verifyOtp.mockResolvedValue({ data: { session: { access_token: "jwt-1" }, user: { id: "u1" } }, error: null });
      mockAdminAuth.admin.signOut.mockResolvedValue({ error: null });
    });

    it("gets a server-side session for the user and signs it out globally", async () => {
      await service.revokeAllSessions("u1");
      expect(mockAdminAuth.admin.getUserById).toHaveBeenCalledWith("u1");
      expect(mockAdminAuth.admin.generateLink).toHaveBeenCalledWith({ type: "magiclink", email: "a@b.c" });
      expect(mockPublicAuth.verifyOtp).toHaveBeenCalledWith({ token_hash: "hh", type: "magiclink" });
      expect(mockAdminAuth.admin.signOut).toHaveBeenCalledWith("jwt-1", "global");
    });

    it("throws a neutral error and logs no token or email when a step fails", async () => {
      mockAdminAuth.admin.signOut.mockResolvedValue({ error: { message: "secret jwt-1 a@b.c", status: 500 } });
      await expect(service.revokeAllSessions("u1")).rejects.toThrow("auth.session_revoke_failed");
      const { LoggerService } = jest.requireMock("../../../../common/logging/logger.service.js");
      expect(JSON.stringify(LoggerService.logError.mock.calls)).not.toMatch(/jwt-1|a@b\.c|hh/);
    });

    it("throws when generateLink or verifyOtp fails and never signs out without a session", async () => {
      mockPublicAuth.verifyOtp.mockResolvedValue({ data: { session: null, user: null }, error: { message: "x" } });
      await expect(service.revokeAllSessions("u1")).rejects.toThrow("auth.session_revoke_failed");
      expect(mockAdminAuth.admin.signOut).not.toHaveBeenCalled();
      mockAdminAuth.admin.generateLink.mockResolvedValue({ data: null, error: { message: "x" } });
      await expect(service.revokeAllSessions("u1")).rejects.toThrow("auth.session_revoke_failed");
    });
  });

  // ─── deleteUser ──────────────────────────────────────────

  describe("deleteAuthUser (ALY-245.4)", () => {
    it("returns deleted on success without a lookup", async () => {
      mockAdminAuth.admin.deleteUser.mockResolvedValue({ data: {}, error: null });
      await expect(service.deleteAuthUser("u1")).resolves.toBe("deleted");
      expect(mockAdminAuth.admin.getUserById).not.toHaveBeenCalled();
    });

    it.each([{ status: 404 }, { code: "user_not_found" }])("treats %p as already gone", async (shape) => {
      mockAdminAuth.admin.deleteUser.mockResolvedValue({ data: null, error: { message: "User not found", ...shape } });
      await expect(service.deleteAuthUser("u1")).resolves.toBe("not_found");
    });

    it("throws a fixed error without the provider text (which may embed an e-mail) and logs nothing with it", async () => {
      mockAdminAuth.admin.deleteUser.mockResolvedValue({
        data: null,
        error: { message: "failed for ana@example.com", status: 500 },
      });
      const err = await service.deleteAuthUser("u1").catch((e: Error) => e);
      expect((err as Error).message).toBe("auth.user_delete_failed");
      const logged = JSON.stringify([
        ...(LoggerService.logInfo as jest.Mock).mock.calls,
        ...(LoggerService.logWarn as jest.Mock).mock.calls,
        ...(LoggerService.logError as jest.Mock).mock.calls,
      ]);
      expect(logged).not.toContain("@");
    });

    it("a thrown transport error is also wrapped without its text", async () => {
      mockAdminAuth.admin.deleteUser.mockRejectedValue(new Error("fetch failed for ana@example.com"));
      await expect(service.deleteAuthUser("u1")).rejects.toThrow(/^auth\.user_delete_failed$/);
    });

    it("keeps a 429 as AuthBoundaryError", async () => {
      const { AuthBoundaryError } = await import("../../../../common/http/auth-boundary-error.js");
      mockAdminAuth.admin.deleteUser.mockResolvedValue({ data: null, error: { message: "slow down", status: 429 } });
      await expect(service.deleteAuthUser("u1")).rejects.toBeInstanceOf(AuthBoundaryError);
    });

    it("existing admin deleteUser logs no e-mail while deleting", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({ data: { user: { id: "u1", email: "ana@example.com" } }, error: null });
      mockAdminAuth.admin.deleteUser.mockResolvedValue({ data: {}, error: null });
      await service.deleteUser("u1");
      const logged = JSON.stringify([
        ...(LoggerService.logInfo as jest.Mock).mock.calls,
        ...(LoggerService.logWarn as jest.Mock).mock.calls,
        ...(LoggerService.logError as jest.Mock).mock.calls,
      ]);
      expect(logged).not.toContain("ana@example.com");
    });
  });

  describe("deleteUser", () => {
    it("should delete user and return true", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({
        data: { user: { id: "u1", email: "a@b.com" } },
        error: null,
      });
      mockAdminAuth.admin.deleteUser.mockResolvedValue({
        data: {},
        error: null,
      });

      const result = await service.deleteUser("u1");

      expect(mockAdminAuth.admin.deleteUser).toHaveBeenCalledWith("u1");
      expect(result).toBe(true);
    });

    it("should throw when getUserById fails for a reason other than not found", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({
        data: { user: null },
        error: { message: "upstream unavailable", status: 503 },
      });

      await expect(service.deleteUser("u1")).rejects.toThrow(
        "SupabaseService.deleteUser failed",
      );
      expect(mockAdminAuth.admin.deleteUser).not.toHaveBeenCalled();
    });

    it("should return false when getUserById returns error", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({
        data: { user: null },
        error: { message: "Not found", status: 404, code: "user_not_found" },
      });

      const result = await service.deleteUser("u1");

      expect(result).toBe(false);
      expect(mockAdminAuth.admin.deleteUser).not.toHaveBeenCalled();
    });

    it("should return true when user is null (already deleted)", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({
        data: { user: null },
        error: null,
      });

      const result = await service.deleteUser("u1");

      expect(result).toBe(true);
      expect(mockAdminAuth.admin.deleteUser).not.toHaveBeenCalled();
    });

    it("should throw when deleteUser fails", async () => {
      mockAdminAuth.admin.getUserById.mockResolvedValue({
        data: { user: { id: "u1", email: "a@b.com" } },
        error: null,
      });
      mockAdminAuth.admin.deleteUser.mockResolvedValue({
        error: { message: "FK constraint" },
      });

      await expect(service.deleteUser("u1")).rejects.toThrow(
        "SupabaseService.deleteUser failed",
      );
    });

    it("should wrap non-Error throws", async () => {
      mockAdminAuth.admin.getUserById.mockRejectedValue(undefined);

      await expect(service.deleteUser("u1")).rejects.toThrow(
        "SupabaseService.deleteUser failed with unknown error for user u1",
      );
    });
  });

  describe('MFA session wrappers (ALY-225.8)', () => {
    const session = { accessToken: 'a', refreshToken: 'r' };

    it('refreshSupabaseSession returns the rotated tokens and hides provider errors', async () => {
      mockPublicAuth.refreshSession.mockResolvedValueOnce({ data: { session: { access_token: 'na', refresh_token: 'nr', user: { id: 'u1' } } }, error: null });
      await expect(service.refreshSupabaseSession('r', 'u1')).resolves.toEqual({ accessToken: 'na', refreshToken: 'nr' });
      mockPublicAuth.refreshSession.mockResolvedValueOnce({ data: { session: null }, error: { message: 'secret detail' } });
      await expect(service.refreshSupabaseSession('r', 'u1')).rejects.toThrow('auth.mfa_session_unavailable');
    });

    it('refreshes on a throwaway client per call, never the shared one, and rejects another user', async () => {
      mockPublicAuth.refreshSession.mockResolvedValue({ data: { session: { access_token: 'na', refresh_token: 'nr', user: { id: 'u1' } } }, error: null });
      (createClient as jest.Mock).mockClear();
      await service.refreshSupabaseSession('r1', 'u1');
      await service.refreshSupabaseSession('r2', 'u1');
      const calls = (createClient as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][2]).toMatchObject({ auth: { persistSession: false, autoRefreshToken: false } });
      await expect(service.refreshSupabaseSession('r3', 'someone-else')).rejects.toThrow('auth.mfa_session_mismatch');
    });

    it('logs op and status only, no provider text or tokens', async () => {
      mockPublicAuth.refreshSession.mockResolvedValueOnce({ data: { session: null }, error: { status: 400, message: 'refresh_token_secret_value' } });
      await expect(service.refreshSupabaseSession('refresh_token_secret_value', 'u1')).rejects.toThrow();
      const logged = JSON.stringify((LoggerService.logWarn as jest.Mock).mock.calls);
      expect(logged).toContain('mfa_supabase_error');
      expect(logged).toContain('refresh');
      expect(logged).toContain('400');
      expect(logged).not.toContain('refresh_token_secret_value');
    });

    it('mfaEnrollWithSession acts as the session user and returns the factor material', async () => {
      mockPublicAuth.setSession.mockResolvedValue({ error: null });
      mockPublicAuth.mfa.enroll.mockResolvedValue({ data: { id: 'f1', totp: { qr_code: 'qr', secret: 's', uri: 'u' } }, error: null });
      await expect(service.mfaEnrollWithSession(session)).resolves.toEqual({ factorId: 'f1', qrCode: 'qr', secret: 's', uri: 'u' });
      expect(mockPublicAuth.setSession).toHaveBeenCalledWith({ access_token: 'a', refresh_token: 'r' });
    });

    it('mfaVerifyWithSession separates a rejected code from an outage', async () => {
      mockPublicAuth.setSession.mockResolvedValue({ error: null });
      mockPublicAuth.mfa.challengeAndVerify.mockResolvedValueOnce({ data: { access_token: 'x', refresh_token: 'y' }, error: null });
      await expect(service.mfaVerifyWithSession(session, 'f1', '123456')).resolves.toEqual({ accessToken: 'x', refreshToken: 'y' });
      mockPublicAuth.mfa.challengeAndVerify.mockResolvedValueOnce({ data: null, error: { status: 422, message: 'bad' } });
      await expect(service.mfaVerifyWithSession(session, 'f1', '000000')).rejects.toMatchObject({ name: 'SupabaseMfaCodeRejectedError' });
      mockPublicAuth.mfa.challengeAndVerify.mockResolvedValueOnce({ data: null, error: { status: 503, message: 'down' } });
      await expect(service.mfaVerifyWithSession(session, 'f1', '000000')).rejects.toThrow('auth.mfa_verify_unavailable');
    });
  });
});
