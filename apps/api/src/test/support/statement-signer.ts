import { generateKeyPairSync, sign } from 'node:crypto';
import type { BillingSettings } from '../../config/billing.js';

/** Signs statements as the billing service does, with two keys made at the start of the test: `billing-1`, and the newer `billing-2`. */
export function statementSigner() {
  const keys = [1, 2].map((generation) => ({ generation, pair: generateKeyPairSync('ed25519') }));
  const settings: BillingSettings = {
    url: 'https://billing.example.test',
    apiOrigin: 'https://api.example.test',
    requestKey: { kid: 'api-1', key: generateKeyPairSync('ed25519').privateKey },
    statementKeys: new Map(keys.map(({ generation, pair }) => [`billing-${generation}`, { generation, key: pair.publicKey }])),
    enforceReadOnly: true,
  };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const statement = (organization: string, changes: Record<string, unknown> = {}): string => {
    const generation = changes.generation === 2 ? 2 : 1;
    const now = Math.floor(Date.now() / 1000);
    const none = { live: false, interval: null, seats: null, periodEndsAt: null };
    const claims = {
      iss: settings.url, aud: settings.apiOrigin, iat: now, exp: now + 300, jti: 'j', organization, revision: 1, generation,
      checkedAt: new Date(now * 1000).toISOString(), plan: 'team', live: true, interval: 'month', seats: 3, periodEndsAt: '2030-01-01T00:00:00.000Z',
      cancelsAt: null, pastDue: false, graceStartedAt: null, readOnlyAt: null, reason: null,
      ...(changes.plan === 'none' ? none : {}), ...changes,
    };
    const text = `${encode({ alg: 'EdDSA', typ: 'allye-entitlement+jwt', kid: `billing-${generation}` })}.${encode(claims)}`;
    return `${text}.${sign(null, Buffer.from(text), keys[generation - 1].pair.privateKey).toString('base64url')}`;
  };
  return { settings, statement };
}
