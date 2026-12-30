import { ConfigService } from '@nestjs/config';
import { OAuthTransactionService } from '../../../../modules/oauth/infrastructure/oauth-transaction.service.js';

describe('dates sent to the OAuth storage', () => {
  it('go as UTC text, inside and outside a transaction, and other values stay as they are', async () => {
    const query = jest.fn(async (_text: string, _values?: unknown[]) => ({ rows: [], rowCount: 0 }));
    const service = new OAuthTransactionService(new ConfigService());
    Object.assign(service, { pool: { query, connect: async () => ({ query, release: jest.fn() }) } });
    const values = [new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6)), null, 'text', 7, ['a']];
    const sent = ['2026-01-02T03:04:05.006Z', null, 'text', 7, ['a']];

    await service.query('SELECT $1', values);
    await service.query('INSERT INTO x VALUES($1)', values);

    expect(query).toHaveBeenCalledWith('SELECT $1', sent);
    expect(query).toHaveBeenCalledWith('INSERT INTO x VALUES($1)', sent);
  });
});
