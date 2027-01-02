import type { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AccessMailDispatcher } from '../../access/gate/access-mail.dispatcher.js';
import { AppModule } from '../../app.module.js';
import { collectControllers } from '../support/route-census.js';

/**
 * ALY-377 AC-09, BR-08: the waitlist, access links and invite codes are switched off. Every controller of AppModule is mounted
 * with empty services, so only the router decides about 404. No database, no network.
 */
describe('the switched-off ways in, over HTTP', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: collectControllers(AppModule) as Type[] })
      .useMocker(() => ({}))
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  }, 60_000);
  afterAll(() => app?.close());

  const status = async (method: 'get' | 'post', path: string) => (await request(app.getHttpServer())[method](path).send(method === 'post' ? {} : undefined)).status;

  it.each([
    ['post', '/api/waitlist'],
    ['post', '/api/access/link/inspect'],
    ['post', '/api/access/redeem'],
    ['post', '/api/auth/oauth/google/start-with-link'],
    ['get', '/api/access/invite-codes'],
    ['post', '/api/access/invite-code/redeem'],
  ] as const)('%s %s answers 404', async (method, path) => {
    expect(await status(method, path)).toBe(404);
  });

  it.each([
    ['post', '/api/access/social/complete'],
    ['get', '/api/auth/oauth/google/start'],
    ['post', '/api/auth/signup'],
    ['post', '/api/auth/accept-invite'],
  ] as const)('%s %s is still there', async (method, path) => {
    expect(await status(method, path)).not.toBe(404);
  });

  it('no timer sends access links', () => {
    expect(Reflect.getMetadataKeys(AccessMailDispatcher.prototype.poll)).toEqual([]);
  });
});
