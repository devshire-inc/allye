/**
 * The database address tests get when none is set (ALY-199): a closed loopback port, so nothing can be reached by
 * accident. The database suites treat it as "no database" and stay skipped (or fail in CI), as with an unset value.
 */
export const CLOSED_DATABASE_URL = 'postgresql://test@127.0.0.1:1/none';

/** True when a real test database address was given. */
export function hasTestDatabase(url: string | undefined): boolean {
  return Boolean(url) && url !== CLOSED_DATABASE_URL;
}
