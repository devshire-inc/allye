import { createHash, generateKeyPairSync } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import { AuthService } from '../../../access/auth/auth.service.js';
import { AuthenticationService } from '../../../access/auth/authentication.service.js';
import { OAuthBridgeService } from '../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import { ProfileService } from '../../../access/auth/profile.service.js';
import { JwtService } from '../../../access/jwt/jwt.service.js';
import { MembersRepository } from '../../../modules/members/infrastructure/members.repository.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../modules/projects/projects-db.harness.js';

/**
 * ALY-361 AC-02 on real PostgreSQL: the real sign-in, profile and people reads; only the login provider and the store
 * of one-time codes are stood in. A skipped run is never evidence.
 */
// ciOnly
describeDb('a deleted team is not listed and cannot be selected (ALY-361 AC-02)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let email: string;

  const now = () => Math.floor(Date.now() / 1000);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const settings: Record<string, string> = {
    API_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    API_JWT_KID: 'deleted-team-test',
  };
  const jwt = new JwtService({ get: (key: string) => settings[key] } as unknown as ConfigService);
  const provider = {
    listMfaFactors: async () => ({ factors: [] }),
    getAuthMethods: async () => ({ hasPassword: true, providers: [] }),
    validateSupabaseTokenAndGetAal: async () => ({
      userId: seed.owner, email, aal: 'aal1', provider: 'google', emailConfirmed: true, amr: [{ method: 'oauth', timestamp: now() }],
    }),
  };
  const permissions = { getPermissionsAsStrings: async () => [] };
  const terms = { getStatus: async () => ({ termsAcceptanceRequired: false }) };
  const verifier = 'v'.repeat(43);
  const codes = {
    consume: async () => ({ payload: { email, challenge: createHash('sha256').update(verifier).digest('base64url') } }),
  };

  const authentication = () =>
    new AuthenticationService(
      {} as never, jwt, provider as never, prisma, permissions as never, {} as never, {} as never, { get: () => 'true' } as never,
    );
  const ids = (teams: Array<{ id: string }>) => teams.map((team) => team.id).sort();

  /** The teams in every place that answers them, by its name. */
  const teamsEverywhere = async () => {
    const refreshToken = await jwt.signRefreshToken({ userId: seed.owner, tenantId: seed.tenantId, authTime: now() - 100 });
    const refreshed: any = await authentication().refreshToken({ refreshToken } as never);
    const social: any = await authentication().socialLogin({ supabaseAccessToken: 'token' } as never);
    const bridge = new OAuthBridgeService(codes as never, provider as never, prisma, authentication(), {} as never, {} as never);
    const exchanged: any = await bridge.exchange('c'.repeat(43), verifier);
    const profile: any = await new ProfileService({} as never, provider as never, prisma, permissions as never, terms as never)
      .getProfile(seed.owner, { tenantId: seed.tenantId });
    const users = new UsersRepository(prisma);
    const listed: any = (await users.listByTenant(seed.tenantId)).find((user) => user.id === seed.owner);
    const opened: any = await users.getByTenant(seed.tenantId, seed.owner);
    const answers = {
      refreshed: ids(refreshed.teams),
      social: ids(social.teams),
      exchanged: ids(exchanged.teams),
      profile: ids(profile.teams),
      listed: listed.team_members.map((row: any) => row.team_id).sort(),
      opened: opened.team_members.map((row: any) => row.team_id).sort(),
    };
    return { answers, active: [refreshed.team?.id, social.team?.id, exchanged.team?.id] };
  };
  const switchTeam = (teamId: string) =>
    new AuthService({} as never, {} as never, {} as never, prisma, {} as never, {} as never, {} as never, {} as never, {} as never)
      .switchTeam(seed.owner, seed.tenantId, teamId);
  const membersOfB = async () => (await new MembersRepository(prisma).list(seed.tenantId, { teamId: seed.teamB })).total;

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    seed = await seedProjectsTenant(prisma);
    email = (await prisma.user.findUniqueOrThrow({ where: { id: seed.owner } })).email;
    await prisma.teamMember.create({ data: { user_id: seed.owner, team_id: seed.teamB } });
  });

  afterAll(async () => {
    if (prisma) await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  });

  it('leaves the team out of sign-in, profile and people lists, and refuses the switch', async () => {
    const everywhere = (teams: string[]) =>
      ({ refreshed: teams, social: teams, exchanged: teams, profile: teams, listed: teams, opened: teams });
    expect((await teamsEverywhere()).answers).toEqual(everywhere([seed.teamA, seed.teamB].sort()));
    await expect(switchTeam(seed.teamB)).resolves.toMatchObject({ team: { id: seed.teamB } });
    await expect(membersOfB()).resolves.toBe(3);

    await prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: new Date() } });

    await expect(teamsEverywhere()).resolves.toEqual({
      answers: everywhere([seed.teamA]),
      active: [seed.teamA, seed.teamA, seed.teamA],
    });
    await expect(switchTeam(seed.teamB)).rejects.toMatchObject({ status: 403, message: 'You are not a member of this team' });
    await expect(membersOfB()).resolves.toBe(0);
  });

  it('a person whose only team was deleted still signs in, with no teams', async () => {
    await prisma.team.updateMany({ where: { tenant_id: seed.tenantId }, data: { deleted_at: new Date() } });
    const { answers, active } = await teamsEverywhere();
    expect(answers).toEqual({ refreshed: [], social: [], exchanged: [], profile: [], listed: [], opened: [] });
    expect(active).toEqual([undefined, undefined, undefined]);
  });
});
