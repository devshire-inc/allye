import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { DATABASE_CERTIFICATE_FILE, pgConnection, prismaDatabaseUrl } from '../../../database/database-tls.js';
import { createPgListenerClient } from '../../../modules/live/live-bus.js';
import { OAuthTransactionService } from '../../../modules/oauth/infrastructure/oauth-transaction.service.js';

const REPO = path.resolve(__dirname, '../../../..');
/* eslint-disable @typescript-eslint/no-var-requires */
const { PAST_HANDSHAKE, REMOTE_HOST, createCertificates, startTlsPostgres } = require(
  path.join(REPO, 'scripts/db/__fixtures__/tls-postgres.cjs'),
);
// The scripts run with plain node and cannot load src/: they hold the same rule in their own file.
const scriptConnection = require(path.join(REPO, 'scripts/db/lib/connection.cjs'));
/* eslint-enable @typescript-eslint/no-var-requires */

type Server = {
  url(query?: string, host?: string): string;
  logins(): number;
  plain(): number;
  close(): Promise<void>;
};
type PgConnection = typeof pgConnection;

const REMOTE = 'postgresql://reader:pw-canary@db.example.test:5432/app';

/** Connects and returns the message of the refusal. The test server never lets a client in. */
async function connectError(config: ReturnType<PgConnection>): Promise<string> {
  const client = new Client({ ...config, connectionTimeoutMillis: 5000 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    return 'connected';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe('database certificate check', () => {
  const certificates = createCertificates();
  const authority: string = certificates.authority('stored');
  certificates.authority('stranger');
  const servers: Server[] = [];
  const start = async (signedBy: string, altName: string): Promise<Server> => {
    const server = await startTlsPostgres(certificates.server(`s${servers.length}`, signedBy, altName));
    servers.push(server);
    return server;
  };

  let trusted: Server;
  let forged: Server;
  let localhostName: Server;

  beforeAll(async () => {
    trusted = await start('stored', `IP:${REMOTE_HOST},DNS:db.example.test`);
    forged = await start('stranger', `IP:${REMOTE_HOST},DNS:db.example.test`);
    localhostName = await start('stored', 'DNS:localhost');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED;
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.close()));
    certificates.remove();
  });

  describe.each<[string, PgConnection]>([
    ['the API', pgConnection],
    ['the scripts', scriptConnection.pgConnection],
  ])('pg connections of %s', (_name, build) => {
    it('accepts a certificate of the stored authority for this host', async () => {
      expect(await connectError(build(trusted.url(), true, authority))).toBe(PAST_HANDSHAKE);
    });

    it('refuses a certificate of another authority before the login is sent (AC-06)', async () => {
      const before = forged.logins();
      expect(await connectError(build(forged.url(), true, authority))).toMatch(/certificate/);
      expect(forged.logins()).toBe(before);
    });

    it('refuses a certificate for another host, also when the address is an IP (AC-06)', async () => {
      const before = localhostName.logins();
      expect(await connectError(build(localhostName.url(), true, authority))).toMatch(/does not match certificate/);
      expect(localhostName.logins()).toBe(before);
    });

    it('checks the name of the address, not the IP it resolves to (AC-06)', async () => {
      jest.spyOn(dns, 'lookup').mockImplementation(((_host: string, options: { all?: boolean }, callback: Function) => {
        if (options.all) callback(null, [{ address: REMOTE_HOST, family: 4 }]);
        else callback(null, REMOTE_HOST, 4);
      }) as never);
      expect(await connectError(build(trusted.url('', 'db.example.test'), true, authority))).toBe(PAST_HANDSHAKE);
      expect(await connectError(build(trusted.url('', 'db.stranger.test'), true, authority))).toMatch(/does not match certificate/);
    });

    it.each([
      'sslmode=no-verify',
      'sslmode=disable',
      'SSLMODE=no-verify',
      'ssl=0',
      'ssl=false',
      'ssl=no-verify',
      'sslmode=require&uselibpqcompat=true',
      'sslmode=no-verify&sslmode=require&sslmode=no-verify',
    ])('still checks the certificate with ?%s in the address (AC-07)', async (query) => {
      const before = [forged.logins(), forged.plain()];
      expect(await connectError(build(forged.url(`?${query}`), true, authority))).toMatch(/certificate/);
      expect([forged.logins(), forged.plain()]).toEqual(before);
    });

    it('does not take the authority from the address (AC-07)', async () => {
      const own = encodeURIComponent(path.join(certificates.dir, 'stranger.cer'));
      expect(await connectError(build(forged.url(`?sslrootcert=${own}`), true, authority))).toMatch(/certificate/);
    });

    it.each(['host=db.stranger.test', 'hostaddr=10.0.0.1', 'port=6000', 'HOST=x'])(
      'refuses ?%s, which would lead to another server, on a remote and on a local address',
      (query) => {
        for (const base of [REMOTE, 'postgresql://reader:pw-canary@localhost:5432/app']) {
          expect(() => build(`${base}?${query}`, true, authority)).toThrow(/must not set host, hostaddr or port/);
        }
      },
    );

    it('leaves a local database as it is, without reading the certificate', () => {
      for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
        const url = `postgresql://u@${host}:5432/x_test?sslmode=disable`;
        expect(build(url, true, '/nowhere/authority.cer')).toEqual({ connectionString: url });
      }
    });

    it('keeps the other parts of the address', () => {
      const { connectionString } = build(`${REMOTE}?pgbouncer=true&sslmode=require&connect_timeout=3`, true, authority);
      expect(connectionString).toBe(`${REMOTE}?pgbouncer=true&connect_timeout=3`);
    });

    it('is encrypted but unchecked only when the check is off, and needs no certificate file then', async () => {
      const config = build(forged.url('?sslmode=disable'), false, '/nowhere/authority.cer');
      const plain = forged.plain();
      expect(await connectError(config)).toBe(PAST_HANDSHAKE);
      expect(forged.plain()).toBe(plain);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['not a certificate', 'hello'],
    ])('stops when the certificate file is %s: names the file, never the address (AC-09)', (label, content) => {
      const file = path.join(certificates.dir, `${label.replace(/ /g, '-')}.pem`);
      if (content !== undefined) fs.writeFileSync(file, content);
      let message = '';
      try {
        build(REMOTE, true, file);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(file);
      expect(message).not.toMatch(/canary|example\.test|postgresql:/);
    });

    it('never repeats an address it cannot read', () => {
      let error: unknown;
      try {
        build('postgresql://u:pw-canary@bad host:x/app', true, authority);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(JSON.stringify([(error as Error).message, (error as Error).stack, { ...(error as Error) }])).not.toContain('canary');
    });
  });

  describe('the address for Prisma', () => {
    it('replaces every TLS part of a remote address and keeps the rest', () => {
      const url = new URL(
        prismaDatabaseUrl(`${REMOTE}?sslaccept=accept_invalid_certs&sslmode=disable&sslidentity=a&sslpassword=b&pgbouncer=true`, true, authority),
      );
      expect(Object.fromEntries(url.searchParams)).toEqual({
        pgbouncer: 'true',
        sslmode: 'require',
        sslaccept: 'strict',
        sslcert: authority,
      });
      expect(url.password).toBe('pw-canary');
    });

    it('leaves a local address, and every address while the check is off, as it is', () => {
      const local = 'postgresql://u@localhost:5432/x_test?schema=public';
      expect(prismaDatabaseUrl(local, true, '/nowhere/authority.cer')).toBe(local);
      expect(prismaDatabaseUrl(REMOTE, false, '/nowhere/authority.cer')).toBe(REMOTE);
    });

    it('refuses an address without a certificate file or with another host in its query', () => {
      expect(() => prismaDatabaseUrl(REMOTE, true, '/nowhere/authority.cer')).toThrow('/nowhere/authority.cer');
      expect(() => prismaDatabaseUrl(`${REMOTE}?host=x`, true, authority)).toThrow(/must not set host/);
    });
  });

  describe('the certificate in the repository', () => {
    it('is the file both sides use and the one whose fingerprint certs/README.md records', () => {
      expect(DATABASE_CERTIFICATE_FILE).toBe(path.join(REPO, 'certs/supabase-root-2021.cer'));
      expect(scriptConnection.DATABASE_CERTIFICATE_FILE).toBe(DATABASE_CERTIFICATE_FILE);
      const { X509Certificate } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
      const { fingerprint256 } = new X509Certificate(fs.readFileSync(DATABASE_CERTIFICATE_FILE));
      expect(fs.readFileSync(path.join(REPO, 'certs/README.md'), 'utf8')).toContain(fingerprint256);
    });
  });

  // The test servers are not signed by the authority of the repository, so each client must refuse them. With the
  // variable on "false" the same client gets through: the refusal comes from the check and from nothing else.
  describe('the clients of the API', () => {
    const listener = async (): Promise<string> => {
      const client = createPgListenerClient(trusted.url('?sslmode=no-verify')) as unknown as Client;
      client.on('error', () => undefined);
      return client.connect().then(() => 'connected', (error: Error) => error.message);
    };

    it('Live refuses, unless the variable is exactly "false"', async () => {
      for (const value of [undefined, 'true', 'False', '0', '']) {
        if (value === undefined) delete process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED;
        else process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED = value;
        expect(await listener()).toMatch(/certificate/);
      }
      process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED = 'false';
      expect(await listener()).toBe(PAST_HANDSHAKE);
    });

    it('OAuth refuses, unless the variable is "false"', async () => {
      const saved = process.env.OAUTH_DATABASE_URL;
      // ConfigService reads process.env first.
      process.env.OAUTH_DATABASE_URL = forged.url('?sslmode=no-verify');
      const logins = async (): Promise<number> => {
        const before = forged.logins();
        const service = new OAuthTransactionService(new ConfigService());
        await expect(service.query('SELECT 1')).rejects.toThrow('OAuth storage unavailable');
        await service.onModuleDestroy();
        return forged.logins() - before;
      };
      try {
        expect(await logins()).toBe(0);
        process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED = 'false';
        expect(await logins()).toBe(1);
      } finally {
        process.env.OAUTH_DATABASE_URL = saved;
      }
    });
  });

  describe('the maintenance scripts', () => {
    const runScript = (script: string, args: string[], env: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const before = trusted.logins();
        const child = spawn(
          process.execPath,
          [path.join(REPO, 'node_modules/ts-node/dist/bin.js'), '--transpile-only', path.join(REPO, 'scripts', script), ...args],
          {
            cwd: certificates.dir,
            env: {
              PATH: process.env.PATH ?? '',
              TS_NODE_PROJECT: path.join(REPO, 'tsconfig.json'),
              DATABASE_URL: trusted.url(),
              ENCRYPTION_KEY: 'a'.repeat(64),
              TARGET_ENV: 'hml',
              ...env,
            },
            stdio: 'ignore',
          },
        );
        child.on('error', reject);
        child.on('close', () => resolve(trusted.logins() - before));
      });

    it.each<[string, string[]]>([
      ['reencrypt-secrets.ts', []],
      ['backfill-embeddings-v2.ts', []],
      ['flip-embedding-version.ts', ['--to', 'v2']],
      ['backfill-app-repo-normalized.ts', ['--dry-run']],
    ])('%s refuses, unless the variable is "false"', async (script, args) => {
      expect(await runScript(script, args, {})).toBe(0);
      expect(await runScript(script, args, { MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' })).toBeGreaterThan(0);
    }, 120_000);
  });
});
