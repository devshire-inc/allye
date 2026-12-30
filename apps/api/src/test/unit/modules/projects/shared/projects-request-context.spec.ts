import { buildProjectsContext, resolveSource } from '../../../../../modules/projects/shared/projects-request-context.js';

describe('projects request context', () => {
  it('returns "mcp" when isMcpDelegation', () => {
    expect(resolveSource({ user: { isMcpDelegation: true } })).toBe('mcp');
  });

  it('returns "web" otherwise', () => {
    expect(resolveSource({ user: {} })).toBe('web');
    expect(resolveSource({})).toBe('web');
  });

  it('builds the context from req.user', () => {
    expect(
      buildProjectsContext({ user: { tenantId: 't', userId: 'u', teamId: 'a', teamIds: ['a', 'b'], isMcpDelegation: true } }),
    ).toEqual({ tenantId: 't', userId: 'u', teamId: 'a', teamIds: ['a', 'b'], source: 'mcp' });
  });

  it('falls back to the active team when teamIds is missing', () => {
    expect(buildProjectsContext({ user: { tenantId: 't', userId: 'u', teamId: 'a' } }).teamIds).toEqual(['a']);
    expect(buildProjectsContext({ user: { tenantId: 't', userId: 'u' } })).toMatchObject({ teamId: null, teamIds: [] });
  });
});
