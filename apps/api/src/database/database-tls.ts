import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ConnectionOptions } from 'node:tls';

/**
 * Certificate check of every remote database connection (ALY-339, ADR-014). The scripts that run with plain node
 * hold the same rule in scripts/db/lib/connection.cjs; src/test/unit/database/database-tls.spec.ts runs one set of
 * tests on both.
 */

/** Two levels up from src/database and from dist/database alike: the root of the repository or of the running build. */
export const DATABASE_CERTIFICATE_FILE = path.resolve(__dirname, '../../certs/supabase-root-2021.cer');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export interface PgConnection {
  connectionString: string;
  ssl?: ConnectionOptions;
}

/** Only the exact value "false" switches the check off. */
export function isCertificateCheckOn(value: string | undefined): boolean {
  return value !== 'false';
}

function parseAddress(connectionString: string): URL {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // The original error carries the address with its password.
    throw new Error('The database address is not a valid URL');
  }
  for (const name of url.searchParams.keys()) {
    if (['host', 'hostaddr', 'port'].includes(name.toLowerCase())) {
      throw new Error('The query of the database address must not set host, hostaddr or port');
    }
  }
  return url;
}

/** The address wins over the options of `pg`, and Prisma reads its TLS settings from there: drop all of them. */
function removeTlsParts(url: URL): void {
  for (const name of [...url.searchParams.keys()]) {
    if (/^(ssl|uselibpqcompat$)/i.test(name)) url.searchParams.delete(name);
  }
}

/** Fails on a missing, empty or damaged file: with an empty authority Node would trust the public ones. */
function readAuthority(certificateFile: string): string {
  try {
    const certificate = fs.readFileSync(certificateFile, 'utf8');
    new X509Certificate(certificate);
    return certificate;
  } catch {
    throw new Error(`Cannot read the certificate of the database authority: ${certificateFile}`);
  }
}

/** Connection options for `pg`. A local database stays as it is. */
export function pgConnection(
  connectionString: string,
  checkCertificate: boolean,
  certificateFile = DATABASE_CERTIFICATE_FILE,
): PgConnection {
  const url = parseAddress(connectionString);
  if (LOOPBACK_HOSTS.has(url.hostname)) return { connectionString };
  removeTlsParts(url);
  if (!checkCertificate) return { connectionString: url.href, ssl: { rejectUnauthorized: false } };
  return {
    connectionString: url.href,
    // host: pg passes only names on, so for an IP address Node would check the certificate against "localhost".
    ssl: { rejectUnauthorized: true, ca: readAuthority(certificateFile), host: url.hostname.replace(/^\[|\]$/g, '') },
  };
}

/** Address for Prisma, whose default accepts any certificate. Unchanged for a local database or with the check off. */
export function prismaDatabaseUrl(
  connectionString: string,
  checkCertificate: boolean,
  certificateFile = DATABASE_CERTIFICATE_FILE,
): string {
  const url = parseAddress(connectionString);
  if (LOOPBACK_HOSTS.has(url.hostname) || !checkCertificate) return connectionString;
  readAuthority(certificateFile);
  removeTlsParts(url);
  url.searchParams.set('sslmode', 'require');
  url.searchParams.set('sslaccept', 'strict');
  url.searchParams.set('sslcert', certificateFile);
  return url.href;
}
