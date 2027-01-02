import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EncryptionService } from '../../../../common/security/index.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { GateModule } from '../../../../access/gate/gate.module.js';
import { RedeemService } from '../../../../access/gate/redeem.service.js';
import { AccessLinkService } from '../../../../access/gate/access-link.service.js';
import { AccessController } from '../../../../access/gate/access.controller.js';
import { AlphaSettingsSeeder } from '../../../../access/gate/gate.config.js';
import { AccessMailDispatcher } from '../../../../access/gate/access-mail.dispatcher.js';
import { ACCESS_MAIL_PORT } from '../../../../access/gate/access-mail.port.js';
import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import { WaitlistGateService } from '../../../../access/gate/waitlist-gate.service.js';
import { InviteCodesController } from '../../../../access/gate/invite-codes.controller.js';
import { InviteCodesService } from '../../../../access/gate/invite-codes.service.js';
import { WaveCapacityService } from '../../../../access/gate/wave-capacity.service.js';
import { SignupGateService } from '../../../../access/gate/signup-gate.service.js';
import { SocialCompleteService } from '../../../../access/gate/social-complete.service.js';
import { SocialGateService } from '../../../../access/gate/social-gate.service.js';
import { AuthBridgeModule } from '../../../../access/auth-bridge/auth-bridge.module.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { OAuthBridgeService } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import { WaitlistController } from '../../../../access/waitlist/waitlist.controller.js';
import { WaitlistModule } from '../../../../access/waitlist/waitlist.module.js';
import { WaitlistPostResponseProcessor } from '../../../../access/waitlist/waitlist-post-response.processor.js';

const prisma = { $executeRaw: jest.fn(async () => 1), $queryRaw: jest.fn(async () => []), user: {} };

/** Stand-in for the app's global providers (DatabaseModule, SecurityModule, AuthModule's SupabaseService). */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: prisma },
    { provide: EncryptionService, useValue: { encrypt: jest.fn(), decrypt: jest.fn() } },
    { provide: MailService, useValue: { send: jest.fn() } },
    { provide: SupabaseService, useValue: {} },
    { provide: JwtService, useValue: {} },
    { provide: PatService, useValue: {} },
    { provide: AuthenticationService, useValue: {} },
  ],
  exports: [PrismaService, EncryptionService, MailService, SupabaseService, JwtService, PatService, AuthenticationService],
})
class FakeGlobalsModule {}

describe('GateModule boot (DI graph)', () => {
  it('resolves AccessLinkService, AccessController and runs the AlphaSettingsSeeder at init', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FakeGlobalsModule, GateModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma) // TermsModule imports DatabaseModule, which would build a real client
      .compile();
    await moduleRef.init();
    expect(moduleRef.get(AccessLinkService)).toBeInstanceOf(AccessLinkService);
    expect(moduleRef.get(AccessController)).toBeInstanceOf(AccessController);
    expect(moduleRef.get(RedeemService)).toBeInstanceOf(RedeemService);
    expect(moduleRef.get(InviteCodesService)).toBeInstanceOf(InviteCodesService);
    expect(() => moduleRef.get(InviteCodesController, { strict: false })).toThrow(); // switched off (ALY-377 AC-09)
    expect(moduleRef.get(AlphaSettingsSeeder)).toBeInstanceOf(AlphaSettingsSeeder);
    expect(prisma.$executeRaw).toHaveBeenCalled();
    await moduleRef.close();
  });

  it('resolves the gate (capacity, disposable list, port) and lets WaitlistModule inject it without a DI cycle (ALY-243.2)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FakeGlobalsModule, WaitlistModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    await moduleRef.init();
    const gate = moduleRef.get(GateModule, { strict: false });
    expect(gate).toBeDefined();
    expect(moduleRef.get(WaitlistGateService, { strict: false })).toBeInstanceOf(WaitlistGateService);
    expect(moduleRef.get(WaveCapacityService, { strict: false })).toBeInstanceOf(WaveCapacityService);
    expect(moduleRef.get(DisposableDomains, { strict: false })).toBeInstanceOf(DisposableDomains);
    const port = moduleRef.get(ACCESS_MAIL_PORT, { strict: false });
    expect(port).toBeInstanceOf(AccessMailDispatcher);
    expect(port).toBe(moduleRef.get(AccessMailDispatcher, { strict: false }));
    expect(await port.sendAccessMail('e1')).toBeUndefined(); // entry not claimable with the stubbed database: no-op
    expect(moduleRef.get(WaitlistPostResponseProcessor, { strict: false })).toBeInstanceOf(WaitlistPostResponseProcessor);
    expect(() => moduleRef.get(WaitlistController, { strict: false })).toThrow(); // switched off (ALY-377 AC-09)
    await moduleRef.close();
  });

  it('resolves the sign-up gate and the services that ask it (ALY-377)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FakeGlobalsModule, GateModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    await moduleRef.init();
    expect(moduleRef.get(SignupGateService)).toBeInstanceOf(SignupGateService);
    expect(moduleRef.get(SocialGateService)).toBeInstanceOf(SocialGateService);
    expect(moduleRef.get(SocialCompleteService)).toBeInstanceOf(SocialCompleteService);
    await moduleRef.close();
  });

  it('a global module that imports the gate can give it AuthenticationService, as AuthModule does', async () => {
    const own = [SupabaseService, JwtService, PatService, AuthenticationService];
    @Global()
    @Module({ imports: [GateModule], providers: own.map((provide) => ({ provide, useValue: {} })), exports: own })
    class AuthSideModule {}
    @Global()
    @Module({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: {} },
      ],
      exports: [PrismaService, EncryptionService],
    })
    class OtherGlobalsModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), OtherGlobalsModule, AuthSideModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    expect(moduleRef.get(SocialCompleteService, { strict: false })).toBeInstanceOf(SocialCompleteService);
    await moduleRef.close();
  });

  it('does not start with sign-up open and no human check', async () => {
    process.env.SIGNUP_OPEN = 'true';
    try {
      const building = Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FakeGlobalsModule, GateModule] })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      await expect(building).rejects.toThrow('SIGNUP_OPEN needs CHALLENGE_PAGE_URL');
    } finally {
      delete process.env.SIGNUP_OPEN;
    }
  });

  it('lets the OAuth bridge (AuthModule side) inject the social gate without a DI cycle (ALY-247.3)', async () => {
    @Module({
      imports: [AuthBridgeModule, GateModule],
      providers: [OAuthBridgeService, { provide: AuthenticationService, useValue: {} }],
    })
    class OAuthSideModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FakeGlobalsModule, OAuthSideModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    await moduleRef.init();
    expect(moduleRef.get(OAuthBridgeService)).toBeInstanceOf(OAuthBridgeService);
    await moduleRef.close();
  });
});
