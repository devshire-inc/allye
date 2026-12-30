import { loggerConfig } from '../../../../common/logging/logger.module.js';

describe('loggerConfig (ALY-337 BR-06)', () => {
  it('a pino line carries the numbers of the request it belongs to', () => {
    const req = { correlationId: 'corr-1', requestId: 'req-1', headers: { authorization: 'x' } };
    expect(loggerConfig.pinoHttp.customProps(req)).toEqual({ correlationId: 'corr-1', requestId: 'req-1' });
  });
});
