import { Test, TestingModule } from "@nestjs/testing";
import { HttpException } from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { DEPLOYMENT_MODE } from "../../../../config/deployment.js";
import { SignupService } from "../../../../access/auth/signup.service.js";
import { TenantsService } from "../../../../modules/tenants/tenants.service.js";
import { UsersService } from "../../../../modules/users/users.service.js";
import { TeamsService } from "../../../../modules/teams/teams.service.js";
import { SupabaseService } from "../../../../access/supabase/supabase.service.js";
import { AccessGroupsService } from "../../../../access/permissions/access-groups/access-groups.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { ConfigService } from "@nestjs/config";
import { LinkService } from "../../../../access/auth-bridge/link.service.js";
import { MailService } from "../../../../common/mail/mail.service.js";
import { SupportedLanguage } from "../../../../common/enums/supported-language.enum.js";

jest.mock("../../../../common/logging/index.js", () => ({
  LoggerService: {
    logInfo: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn(),
    logOperationStart: jest.fn(),
    logOperationEnd: jest.fn(),
    logExternalCall: jest.fn(),
  },
}));

describe("SignupService (signup closed, ALY-237)", () => {
  let service: SignupService;
  let collaborators: Record<string, Record<string, jest.Mock>>;
  let ownMail: string;

  const signupDto = {
    email: "alice@test.com",
    password: "StrongP@ss1",
    name: "Alice",
    tenantName: "AliceCorp",
    teamName: "Development",
    language: SupportedLanguage.EN_US,
  };

  const refusal = async (promise: Promise<unknown>) => {
    const err = await promise.then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toMatchObject({ statusCode: 403, code: "SIGNUP_CLOSED" });
    expect(err.getResponse().message).toBe("Sign up is closed.");
  };

  const expectNoCollaboratorCalled = () => {
    for (const [name, group] of Object.entries(collaborators)) {
      for (const [method, fn] of Object.entries(group)) {
        if (fn.mock.calls.length > 0) throw new Error(`${name}.${method} was called`);
      }
    }
  };

  beforeEach(async () => {
    ownMail = "false";
    const fns = (...names: string[]) => Object.fromEntries(names.map((n) => [n, jest.fn()]));
    collaborators = {
      tenants: fns("create"),
      users: fns("findDeletedByEmail", "findByEmail", "validateEmail", "createLocalUser", "anonymizeDeletedUser"),
      teams: fns("create"),
      supabase: fns("createUser", "createLinkTarget", "updateUserPassword", "isEmailConfirmed"),
      accessGroups: fns("addUserToGroups"),
      links: fns("issue", "revokeOthers", "checkMailCap"),
      mail: fns("send"),
      plan: fns("findFirst"),
      subscription: fns("create"),
      accessGroup: fns("create"),
      accessGroupPermission: fns("create"),
      tenantUser: fns("findFirst"),
      tenantUserAccessGroup: fns("create"),
      user: fns("findFirst"),
    };
    const c = collaborators;
    const prisma = {
      plan: c.plan,
      subscription: c.subscription,
      accessGroup: c.accessGroup,
      accessGroupPermission: c.accessGroupPermission,
      tenantUser: c.tenantUser,
      tenantUserAccessGroup: c.tenantUserAccessGroup,
      user: c.user,
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SignupService,
        { provide: I18nService, useValue: { translate: jest.fn((k: string) => k) } },
        { provide: TenantsService, useValue: c.tenants },
        { provide: UsersService, useValue: c.users },
        { provide: TeamsService, useValue: c.teams },
        { provide: SupabaseService, useValue: c.supabase },
        { provide: AccessGroupsService, useValue: c.accessGroups },
        { provide: PrismaService, useValue: prisma },
        { provide: LinkService, useValue: c.links },
        { provide: MailService, useValue: c.mail },
        { provide: DEPLOYMENT_MODE, useValue: "self_hosted" },
        { provide: ConfigService, useValue: { get: (k: string) => (k === "AUTH_OWN_MAIL_ENABLED" ? ownMail : undefined) } },
      ],
    }).compile();
    service = module.get(SignupService);
  });

  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };

  describe.each(["false", "true"])("AUTH_OWN_MAIL_ENABLED=%s", (flag) => {
    beforeEach(() => {
      ownMail = flag;
    });

    it("AC-01: signup answers 403 SIGNUP_CLOSED and touches no collaborator", async () => {
      await refusal(service.signup(signupDto));
      await flush();
      expectNoCollaboratorCalled();
    });

    it("BR-01/BR-02: refuses even for a deleted or existing email, with no anonymization", async () => {
      collaborators.users.findDeletedByEmail.mockResolvedValue({ id: "deleted-1" });
      collaborators.users.findByEmail.mockResolvedValue({ id: "u1", status: "inactive" });
      collaborators.users.findDeletedByEmail.mockClear();
      collaborators.users.findByEmail.mockClear();
      await refusal(service.signup(signupDto));
      await flush();
      expectNoCollaboratorCalled();
    });

    it("BR-01: refuses an empty or malformed body the same way", async () => {
      await refusal(service.signup({} as any));
      await refusal(service.signup(undefined as any));
      expectNoCollaboratorCalled();
    });

    it("AC-02/BR-03: resendVerification answers the neutral message, issues no link and sends no mail", async () => {
      await expect(service.resendVerification("Alice@Test.com")).resolves.toEqual({ message: "Verification email sent" });
      await flush();
      expectNoCollaboratorCalled();
    });
  });

  // signup() refuses before it gets there, so the two closed paths are called directly
  it.each(["signupOwnMail", "signupSupabaseMail"])("ALY-342 AC-15: %s takes the plan of the server, and creates no organization without it", async (path) => {
    collaborators.supabase.createLinkTarget.mockResolvedValue({ userId: "u1" });
    collaborators.supabase.createUser.mockResolvedValue({ id: "u1" });
    collaborators.plan.findFirst.mockResolvedValue(null);

    await expect((service as unknown as Record<string, (dto: unknown) => Promise<unknown>>)[path](signupDto)).rejects.toThrow();

    expect(collaborators.plan.findFirst).toHaveBeenCalledWith({ where: { name: "Self-hosted", is_active: true } });
    expect(collaborators.tenants.create).not.toHaveBeenCalled();
  });
});
