/** Only a database that this passes is copied, and its copies are deleted: see src/test/database-environment.cjs. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { disposableDatabase } = require('../../database-environment.cjs') as {
  disposableDatabase(address: string | undefined, databaseUrl: string | undefined): URL | null;
};

describe('the database that the test environment may copy', () => {
  const GOOD = 'postgresql://postgres:test@127.0.0.1:5432/allye_oauth_test';

  it('accepts a loopback database whose name ends in _oauth_test, when both settings name it', () => {
    expect(disposableDatabase(GOOD, GOOD)?.pathname).toBe('/allye_oauth_test');
  });

  it.each([
    ['another host', 'postgresql://postgres:test@db.example.com:5432/allye_oauth_test'],
    ['a host that only starts like loopback', 'postgresql://postgres:test@127.0.0.1.example.com:5432/allye_oauth_test'],
    ['another name', 'postgresql://postgres:test@127.0.0.1:5432/allye'],
    ['a name that goes on after the ending', 'postgresql://postgres:test@127.0.0.1:5432/allye_oauth_test_copy'],
    ['another kind of server', 'mysql://root:test@127.0.0.1:3306/allye_oauth_test'],
    ['a text that is no address', 'allye_oauth_test'],
    ['an empty value', ''],
    ['no value', undefined],
  ])('refuses %s', (_what, address) => {
    expect(disposableDatabase(address, address)).toBeNull();
  });

  it('refuses when the two settings differ or one is missing', () => {
    expect(disposableDatabase(GOOD, GOOD.replace('allye_', 'other_'))).toBeNull();
    expect(disposableDatabase(GOOD, undefined)).toBeNull();
    expect(disposableDatabase(undefined, GOOD)).toBeNull();
  });
});
