import { parseDeploymentMode } from '../../../config/deployment.js';

/** ALY-342 D-09, BR-11: the operator's setting says who runs the server. */
describe('parseDeploymentMode', () => {
  it.each([
    [undefined, 'cloud'],
    ['', 'cloud'],
    ['  ', 'cloud'],
    ['cloud', 'cloud'],
    ['self_hosted', 'self_hosted'],
    [' self_hosted ', 'self_hosted'],
  ])('%j -> %s', (raw, mode) => {
    expect(parseDeploymentMode(raw)).toBe(mode);
  });

  it.each(['self-hosted', 'SELF_HOSTED', 'true', 'selfhosted'])('%j refuses to start and names the setting, never the value', (raw) => {
    expect(() => parseDeploymentMode(raw)).toThrow(/^ALLYE_DEPLOYMENT must be cloud or self_hosted$/);
  });
});

/** The start with everything it builds replaced: any call on the app answers the app. */
describe('the start log', () => {
  it('names the mode of the server and the exact version of Node', async () => {
    const app: unknown = new Proxy(() => undefined, { get: (_t, key) => (key === 'then' ? undefined : () => app), apply: () => app });
    jest.doMock('../../../app.module', () => ({ AppModule: class {} }));
    jest.doMock('@nestjs/core', () => ({ ...jest.requireActual('@nestjs/core'), NestFactory: { create: async () => app } }));
    jest.doMock('@nestjs/swagger', () => ({ ...jest.requireActual('@nestjs/swagger'), SwaggerModule: { createDocument: jest.fn(), setup: jest.fn() } }));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const { LoggerService } = await import('../../../common/logging/logger.service.js');
    const logInfo = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    const before = { ...process.env };
    Object.assign(process.env, { ALLYE_DEPLOYMENT: 'self_hosted', NODE_ENV: 'production' });
    try {
      await import('../../../main.js');
      await new Promise((resolve) => setImmediate(resolve));
      expect(logInfo).toHaveBeenCalledWith('deployment_mode', { data: { mode: 'self_hosted' } });
      expect(logInfo).toHaveBeenCalledWith('node_version', { data: { version: process.versions.node } });
    } finally {
      process.env = before;
      jest.restoreAllMocks();
    }
  });
});
