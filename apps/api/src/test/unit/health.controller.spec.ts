import { HealthController } from '../../health.controller.js';

describe('HealthController', () => {
  const { version } = process;
  const original = process.env.APP_RELEASE_SHA;

  beforeEach(() => Object.defineProperty(process, 'version', { value: 'v26.15.1', configurable: true }));

  afterEach(() => {
    Object.defineProperty(process, 'version', { value: version, configurable: true });
    if (original === undefined) delete process.env.APP_RELEASE_SHA;
    else process.env.APP_RELEASE_SHA = original;
  });

  // The exact version of Node is only in the start log, never in this public answer.
  it('reports ok, the major version of Node and the deployed release when stamped', () => {
    process.env.APP_RELEASE_SHA = 'abc123';
    expect(new HealthController().getHealth()).toEqual({ status: 'ok', release: 'abc123', node: '26' });
  });

  it('reports a null release when not stamped', () => {
    delete process.env.APP_RELEASE_SHA;
    expect(new HealthController().getHealth()).toEqual({ status: 'ok', release: null, node: '26' });
  });
});
