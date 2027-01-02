import "reflect-metadata";
import { Global, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { I18nService } from "nestjs-i18n";
import { AuthBridgeModule } from "../../../../access/auth-bridge/auth-bridge.module.js";
import { MfaBridgeService } from "../../../../access/auth-bridge/mfa-bridge.service.js";
import { MfaTicketService } from "../../../../access/auth-bridge/mfa-ticket.service.js";
import { SupabaseService } from "../../../../access/supabase/supabase.service.js";
import { AuthModule } from "../../../../access/auth/auth.module.js";
import { AuthenticationService } from "../../../../access/auth/authentication.service.js";
import { PasswordService } from "../../../../access/auth/password.service.js";
import { SignupService } from "../../../../access/auth/signup.service.js";
import { LinkService } from "../../../../access/auth-bridge/link.service.js";
import { JwtService } from "../../../../access/jwt/jwt.service.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { AccessGroupsService } from "../../../../access/permissions/access-groups/access-groups.service.js";
import { AccountFailureLimiter } from "../../../../common/security/account-failure-limiter.js";
import { MailService } from "../../../../common/mail/mail.service.js";
import { TeamsService } from "../../../../modules/teams/teams.service.js";
import { TenantsService } from "../../../../modules/tenants/tenants.service.js";
import { UsersService } from "../../../../modules/users/users.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { PasskeyNoticeService } from "../../../../access/passkeys/passkey-notice.service.js";
import { SessionEndService } from "../../../../access/auth/session-end.service.js";
import { LivePushRepository } from "../../../../modules/live/infrastructure/live-push.repository.js";
import { LiveModule } from "../../../../modules/live/live.module.js";
import { LivePushStoreModule, LivePushSubscriptionCleaner } from "../../../../modules/live/push/push-store.module.js";
import { PUSH_SUBSCRIPTION_CLEANER } from "../../../../modules/live/push/push-subscription-cleaner.port.js";
import { LivePushService } from "../../../../modules/live/push/push.service.js";

/**
 * ALY-274.4 pass B wiring: the store module gives ONE LivePushRepository and the cleaner token; the access layer imports the store
 * module, never LiveModule (no access -> live cycle). The Nest resolution is real; only Prisma and the services outside the
 * slice are stubs.
 */
@Global()
@Module({
  providers: [{ provide: PrismaService, useValue: {} }, { provide: SupabaseService, useValue: {} }, { provide: MfaTicketService, useValue: {} }],
  exports: [PrismaService, SupabaseService, MfaTicketService],
})
class StubGlobalModule {}

/** Everything else the three AuthModule services inject, as inert stubs (only the cleaner is real). */
const AUTH_SERVICE_DEPS = [I18nService, ConfigService, LinkService, MailService, TenantsService, UsersService, TeamsService, AccessGroupsService, JwtService, PermissionsService, AccountFailureLimiter, SessionEndService, PasskeyNoticeService];
@Global()
@Module({
  providers: AUTH_SERVICE_DEPS.map((token) => ({ provide: token, useValue: {} })),
  exports: AUTH_SERVICE_DEPS,
})
class StubAuthDepsModule {}

const importsOf = (m: unknown): unknown[] => Reflect.getMetadata("imports", m as object) ?? [];
const providersOf = (m: unknown): unknown[] => Reflect.getMetadata("providers", m as object) ?? [];

describe("LivePushStoreModule wiring (ALY-274.4)", () => {
  it("resolves the cleaner token to the real cleaner over the same repository the Live module uses", async () => {
    const ref = await Test.createTestingModule({ imports: [StubGlobalModule, LivePushStoreModule] }).compile();
    const cleaner = ref.get(PUSH_SUBSCRIPTION_CLEANER);
    expect(cleaner).toBeInstanceOf(LivePushSubscriptionCleaner);
    expect((cleaner as unknown as { repository: unknown }).repository).toBe(ref.get(LivePushRepository));
  });

  it("injects the cleaner into a consumer by token (MfaBridgeService over the real module)", async () => {
    const ref = await Test.createTestingModule({ imports: [StubGlobalModule, LivePushStoreModule], providers: [MfaBridgeService] }).compile();
    expect((ref.get(MfaBridgeService) as unknown as { pushCleaner: unknown }).pushCleaner).toBeInstanceOf(LivePushSubscriptionCleaner);
  });

  it("LiveModule, AuthModule and AuthBridgeModule import the store module; LiveModule no longer provides the repository itself", () => {
    for (const m of [LiveModule, AuthModule, AuthBridgeModule]) expect(importsOf(m)).toContain(LivePushStoreModule);
    expect(providersOf(LiveModule)).not.toContain(LivePushRepository);
    expect(providersOf(LiveModule)).toContain(LivePushService);
  });

  it("the access layer never imports LiveModule (no cycle through its controllers and guards)", () => {
    for (const m of [AuthModule, AuthBridgeModule]) expect(importsOf(m)).not.toContain(LiveModule);
  });

  // The AuthModule graph itself (OAuth core, users, tenants, mail...) cannot be compiled cheaply in a unit test, so this
  // proves the two halves separately: AuthModule provides these exact classes AND imports the store module (metadata), and the
  // same real classes, built by Nest with only the store module real, receive a defined cleaner. Dropping LivePushStoreModule from
  // AuthModule fails the metadata half; dropping the @Inject token from a consumer fails the Nest half.
  it("PasswordService, SignupService and AuthenticationService are AuthModule providers and each gets a DEFINED pushCleaner", async () => {
    for (const cls of [PasswordService, SignupService, AuthenticationService]) expect(providersOf(AuthModule)).toContain(cls);
    expect(importsOf(AuthModule)).toContain(LivePushStoreModule);
    const ref = await Test.createTestingModule({
      imports: [StubGlobalModule, StubAuthDepsModule, LivePushStoreModule],
      providers: [PasswordService, SignupService, AuthenticationService],
    }).compile();
    for (const cls of [PasswordService, SignupService, AuthenticationService]) {
      const cleaner = (ref.get(cls) as unknown as { pushCleaner: unknown }).pushCleaner;
      expect(cleaner).toBeDefined();
      expect(cleaner).toBeInstanceOf(LivePushSubscriptionCleaner);
    }
  });
});
