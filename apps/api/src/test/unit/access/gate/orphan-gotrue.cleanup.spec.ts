import { captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { buildSignup } from './signup.harness.js';

describe('OrphanGotrueCleanup', () => {
  let logs: LogCapture;
  beforeEach(() => (logs = captureLogs()));
  afterEach(() => logs.restore());
  const input = { userId: 'gt-1', email: 'ana@corp.test' };

  it('deletes a provider user without an account, and logs no address', async () => {
    const h = buildSignup({ people: [{ id: 'gt-1', email: 'ana@corp.test', status: 'deleted' }] });
    expect(await h.cleanup.deleteIfOrphan(input)).toBe(true);
    expect(h.provider.deleteAuthUser).toHaveBeenCalledWith('gt-1');
    expect(logs.text()).toContain('orphan.gotrue_deleted');
    expect(logs.text()).not.toContain('corp.test');
  });

  it.each([
    ['the address has an account', { id: 'other', email: 'Ana@corp.test', status: 'invited' }, input],
    ['the user belongs to an account with another address', { id: 'gt-1', email: 'moved@corp.test', status: 'active' }, input],
    ['there is no id', { id: 'x', email: 'x@corp.test', status: 'active' }, { ...input, userId: '' }],
  ])('deletes nothing when %s', async (_name, person, asked) => {
    const h = buildSignup({ people: [person] });
    expect(await h.cleanup.deleteIfOrphan(asked)).toBe(false);
    expect(h.provider.deleteAuthUser).not.toHaveBeenCalled();
  });

  it('deletes nothing when the accounts cannot be read, and never throws', async () => {
    const h = buildSignup();
    h.tables.client.user.findFirst.mockRejectedValueOnce(new Error('down ana@corp.test'));
    expect(await h.cleanup.deleteIfOrphan(input)).toBe(false);
    expect(h.provider.deleteAuthUser).not.toHaveBeenCalled();
    h.provider.deleteAuthUser.mockRejectedValueOnce(new Error('down ana@corp.test'));
    expect(await h.cleanup.deleteIfOrphan(input)).toBe(false);
    expect(logs.text()).toContain('orphan.gotrue_delete_failed');
    expect(logs.text()).not.toContain('corp.test');
  });
});
