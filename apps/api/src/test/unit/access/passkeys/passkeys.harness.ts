import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PasskeyConfirmController } from '../../../../access/passkeys/passkey-confirm.controller.js';
import { PasskeyConfirmService } from '../../../../access/passkeys/passkey-confirm.service.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { PasskeyProofService } from '../../../../access/passkeys/passkey-proof.service.js';
import { PasskeyRequestsService } from '../../../../access/passkeys/passkey-requests.service.js';
import { PasskeySignInController } from '../../../../access/passkeys/passkey-sign-in.controller.js';
import { PasskeySignInService } from '../../../../access/passkeys/passkey-sign-in.service.js';
import { PasskeysController } from '../../../../access/passkeys/passkeys.controller.js';
import { PasskeysRepository } from '../../../../access/passkeys/passkeys.repository.js';
import { PasskeysService } from '../../../../access/passkeys/passkeys.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { TEST_TENANT_ID } from '../../../factories.js';
import { turnPasskeysOn } from '../../../support/passkey-table.js';
import { SoftPasskey } from '../../../support/soft-passkey.js';
import type { FakeGoTrue } from '../auth-bridge/fake-gotrue.js';
import { buildCodeFlow } from '../sign-in-code/code-flow.harness.js';

export const ORIGIN = 'https://app.example.test';
export const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'ana@example.test' };
export const BEN = { id: '22222222-2222-4222-8222-222222222222', email: 'ben@example.test' };
export const INVALID = { statusCode: 401, code: 'PASSKEY_INVALID', message: 'This passkey did not work. Try again or sign in another way.' };
export const now = () => Math.floor(Date.now() / 1000);

/**
 * Test support: the passkey routes over HTTP with real services, beside the routes of buildCodeFlow (code by mail, second steps),
 * on the same people, provider and store. Passkeys are on until `close`.
 */
export async function buildPasskeyFlow(gotrue: FakeGoTrue) {
  const turnOff = turnPasskeysOn();
  const flow = await buildCodeFlow(gotrue);
  flow.users.push({ ...ANA, status: 'active' }, { ...BEN, status: 'active' });
  flow.provider.add({ ...ANA, confirmed: true });
  flow.provider.add({ ...BEN, confirmed: true });

  const requests = new PasskeyRequestsService(flow.store as never);
  const repository = new PasskeysRepository(flow.prisma as never);
  const proofs = new PasskeyProofService(requests, repository);
  // The writes of one person; what a rollback undoes is in the database tests
  Object.assign(flow.prisma, {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(flow.prisma),
    $queryRaw: async () => [],
    tenantUser: {
      count: async ({ where }: { where: { user_id: string } }) => {
        const user = flow.users.find(({ id }) => id === where.user_id);
        return [user?.mfaRequired, user?.alsoIn?.status === 'active' && user.alsoIn.mfa_required].filter(Boolean).length;
      },
    },
  });
  const notice = new PasskeyNoticeService(flow.prisma as never, flow.mail as never, { get: () => 'true' } as never);
  const passkeys = new PasskeysService(requests, proofs, repository, flow.authentication, flow.supabase, notice);
  const module = await Test.createTestingModule({
    controllers: [PasskeySignInController, PasskeyConfirmController, PasskeysController],
    providers: [
      { provide: PasskeySignInService, useValue: new PasskeySignInService(requests, proofs, flow.authentication) },
      { provide: PasskeysService, useValue: passkeys },
      { provide: PasskeyConfirmService, useValue: new PasskeyConfirmService(requests, proofs, repository, flow.authentication) },
    ],
  })
    .overrideGuard(AuthGuard).useValue({
      canActivate: (context: ExecutionContext) => {
        if (!flow.session.user) throw new UnauthorizedException();
        context.switchToHttp().getRequest().user = flow.session.user;
        return true;
      },
    })
    .compile();
  const app: INestApplication = module.createNestApplication();
  app.useGlobalPipes(createValidationPipe());
  await app.init();
  const http = () => request(app.getHttpServer());

  /** A stored passkey of the person, and the device that holds it. */
  async function stored(person = ANA, name = 'Laptop') {
    const device = new SoftPasskey(ORIGIN);
    const { requestId, options } = await requests.openRegistration({ ...person, name: 'Ana' }, []);
    const proved = await proofs.proveRegistration(person.id, { requestId, response: device.register(options as never) });
    return { device, row: flow.prisma.passkey.add({ ...(proved as object), user_id: person.id, name }) };
  }

  /** A web session that began an hour ago, as AuthGuard puts it on the request. */
  function signedIn(person = ANA, more: object = {}) {
    const began = now() - 3600;
    flow.session.user = { principal: 'jwt', userId: person.id, email: person.email, name: 'Ana', tenantId: TEST_TENANT_ID, authTime: began, sessionStart: began, ...more };
    return began;
  }

  /** The claims of the newest access token and refresh token. */
  const claims = () => ({
    access: flow.jwt.sign.mock.calls.at(-1)?.[0],
    refresh: (flow.authentication as unknown as { jwtService: { signRefreshToken: jest.Mock } }).jwtService.signRefreshToken.mock.calls.at(-1)?.[0],
  });

  /** Puts the newest token on the session, as the web app and AuthGuard do. */
  function useNewTokens() {
    const { access } = claims();
    Object.assign(flow.session.user!, { authTime: access.auth_time, sessionStart: access.session_start ?? access.auth_time, mfaVerifiedAt: access.mfaVerifiedAt });
  }

  const close = async () => {
    await app.close();
    await flow.app.close();
    turnOff();
  };
  return { ...flow, http, others: () => request(flow.app.getHttpServer()), requests, proofs, repository, stored, signedIn, claims, useNewTokens, close };
}
export type PasskeyFlow = Awaited<ReturnType<typeof buildPasskeyFlow>>;
