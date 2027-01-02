import { BRIDGE_KINDS, LINK_KINDS, LINK_TYPES, type BridgeKind } from '../../../../access/auth-bridge/auth-bridge.types.js';

describe('auth-bridge kinds (ALY-243.1)', () => {
  it('lists the 14 stored kinds', () => {
    expect([...BRIDGE_KINDS].sort()).toEqual(
      [
        'link_invite',
        'link_signup',
        'link_recovery',
        'link_access',
        'mfa_ticket',
        'oauth_state',
        'oauth_code',
        'mail_cap',
        'mfa_lock',
        'social_intent',
        'sign_in_code',
        'confirm_code',
        'code_limit',
        'passkey_challenge',
      ].sort(),
    );
  });

  it('maps every link type to its link_<type> kind', () => {
    expect(LINK_TYPES).toContain('access');
    expect([...LINK_KINDS].sort()).toEqual(LINK_TYPES.map((t) => `link_${t}`).sort());
    for (const kind of LINK_KINDS) expect(BRIDGE_KINDS).toContain(kind as BridgeKind);
  });
});
