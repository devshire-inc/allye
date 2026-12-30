import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { prismaDatabaseUrl } from '../../../database/database-tls.js';
import { PrismaService } from '../../../database/prisma.service.js';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { REMOTE_HOST, createCertificates, startTlsPostgres } = require(
  path.resolve(__dirname, '../../../../scripts/db/__fixtures__/tls-postgres.cjs'),
);

type Server = { url(query?: string): string; logins(): number; plain(): number; close(): Promise<void> };

/** The real query engine of Prisma against a TLS server: what it accepts is decided by its own library, not by pg. */
describe('Prisma and the certificate of the database', () => {
  const certificates = createCertificates();
  const authority: string = certificates.authority('stored');
  certificates.authority('stranger');
  let trusted: Server;
  let forged: Server;
  let otherHost: Server;
  const saved = process.env.DATABASE_URL;

  beforeAll(async () => {
    trusted = await startTlsPostgres(certificates.server('trusted', 'stored', `IP:${REMOTE_HOST}`));
    forged = await startTlsPostgres(certificates.server('forged', 'stranger', `IP:${REMOTE_HOST}`));
    otherHost = await startTlsPostgres(certificates.server('other', 'stored', 'DNS:db.other.test'));
  });

  afterEach(() => {
    process.env.DATABASE_URL = saved;
    delete process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED;
  });

  afterAll(async () => {
    await Promise.all([trusted, forged, otherHost].map((server) => server?.close()));
    certificates.remove();
  });

  const connectError = async (client: PrismaClient): Promise<string> => {
    try {
      await client.$connect();
      return 'connected';
    } catch (error) {
      return (error as Error).message;
    } finally {
      await client.$disconnect();
    }
  };
  const connect = (url: string) =>
    connectError(new PrismaClient({ datasources: { db: { url: prismaDatabaseUrl(url, true, authority) } }, log: [] }));

  it('gets past the handshake with the stored authority and the right host', async () => {
    expect(await connect(trusted.url())).toMatch(/Authentication failed/);
    expect(trusted.logins()).toBe(1);
  });

  it.each(['', '?sslmode=disable', '?sslmode=prefer&sslaccept=accept_invalid_certs', '?SSLACCEPT=accept_invalid_certs'])(
    'refuses another authority before the login is sent, address part "%s" (AC-06, AC-07)',
    async (query) => {
      expect(await connect(forged.url(query))).toMatch(/certificate verify failed/);
      expect([forged.logins(), forged.plain()]).toEqual([0, 0]);
    },
  );

  it('refuses a certificate for another host (AC-06)', async () => {
    expect(await connect(otherHost.url())).toMatch(/certificate verify failed.*mismatch/s);
    expect(otherHost.logins()).toBe(0);
  });

  it('PrismaService checks by default with the authority of the repository; "false" is the way back', async () => {
    process.env.DATABASE_URL = forged.url();
    expect(await connectError(new PrismaService())).toMatch(/certificate verify failed/);
    expect(forged.logins()).toBe(0);

    process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED = 'false';
    expect(await connectError(new PrismaService())).toMatch(/Authentication failed/);
    expect(forged.logins()).toBe(1);
  });
});
