import { HealthController } from '../../health.controller.js';

describe('HealthController', () => {
  const original = process.env.APP_RELEASE_SHA;

  afterEach(() => {
    if (original === undefined) delete process.env.APP_RELEASE_SHA;
    else process.env.APP_RELEASE_SHA = original;
  });

  it('reports ok and the deployed release when stamped', () => {
    process.env.APP_RELEASE_SHA = 'abc123';
    expect(new HealthController().getHealth()).toEqual({ status: 'ok', release: 'abc123' });
  });

  it('reports a null release when not stamped', () => {
    delete process.env.APP_RELEASE_SHA;
    expect(new HealthController().getHealth()).toEqual({ status: 'ok', release: null });
  });
});
