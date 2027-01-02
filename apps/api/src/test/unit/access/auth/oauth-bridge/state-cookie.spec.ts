import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { OAuthBridgeController } from '../../../../../access/auth/oauth-bridge/oauth-bridge.controller.js';
import { OAuthBridgeService } from '../../../../../access/auth/oauth-bridge/oauth-bridge.service.js';

/** ALY-377 AC-20: over HTTP, which state reaches the sign-in. */
describe('the state cookie of the social sign-in', () => {
  const STATE = 'S'.repeat(43);
  const service = {
    start: jest.fn(async () => ({ providerUrl: 'https://provider.example.test/', stateId: STATE })),
    callback: jest.fn(async (state: string | undefined) => (state === STATE ? 'https://app.example.test/?code=c' : { ok: false, reason: 'sign_in_failed' })),
  };
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [OAuthBridgeController], providers: [{ provide: OAuthBridgeService, useValue: service }] }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  const cookies = (response: request.Response) => response.headers['set-cookie'] as unknown as string[];
  const back = (cookie: string) => request(app.getHttpServer()).get('/auth/oauth/callback?code=pc').set('Cookie', cookie);

  it('is a __Host- cookie as browsers demand it: Secure, Path=/ and no Domain', async () => {
    for (const started of [
      await request(app.getHttpServer()).get('/auth/oauth/google/start'),
      await request(app.getHttpServer()).post('/auth/oauth/google/start-with-link').send({ linkToken: 'l' }),
    ]) {
      expect(cookies(started)).toEqual([expect.stringMatching(new RegExp(`^__Host-ob_state=${STATE}; Max-Age=600; Path=/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$`))]);
    }
  });

  it('comes back once: the sign-in goes on, and the cookie is removed with the same attributes', async () => {
    const response = await back(`a=1; __Host-ob_state=${STATE}`);
    expect([response.status, response.headers.location]).toEqual([302, 'https://app.example.test/?code=c']);
    expect(cookies(response)).toEqual([expect.stringMatching(/^__Host-ob_state=; Path=\/; Expires=Thu, 01 Jan 1970[^;]+; HttpOnly; Secure; SameSite=Lax$/)]);
  });

  it.each([
    ['twice, the right one first', `__Host-ob_state=${STATE}; __Host-ob_state=other`],
    ['twice, the right one last', `__Host-ob_state=other; __Host-ob_state=${STATE}`],
    ['twice with the same value', `__Host-ob_state=${STATE}; __Host-ob_state=${STATE}`],
    ['twice, one empty', `__Host-ob_state=; __Host-ob_state=${STATE}`],
    ['without the __Host- name', `ob_state=${STATE}`],
    ['in other capitals', `__host-ob_state=${STATE}`],
    ['with no cookie', 'a=1'],
  ])('%s: refused, with no code', async (_name, cookie) => {
    const response = await back(cookie);
    expect(service.callback).toHaveBeenLastCalledWith(undefined, 'pc', undefined);
    expect(response.status).toBe(303);
    expect(response.headers.location).toMatch(/\/hq\/login\?reason=sign_in_failed$/);
  });
});
