import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** Test support: a device in software that holds one passkey. It makes real keys and proofs, in the JSON form of the browser. */
type Cbor = number | string | Buffer | Cbor[] | Map<number | string, Cbor>;

function head(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  return Buffer.from([(major << 5) | 25, value >> 8, value & 255]);
}

function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, entry]) => [cbor(key), cbor(entry)])]);
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest();
const bytes = (value: unknown) => Buffer.from(String(value), 'base64url');

type Algorithm = 'ES256' | 'EdDSA' | 'RS256' | 'ES384';

function newKey(algorithm: Algorithm): { privateKey: KeyObject; cose: Map<number, Cbor>; hash: string | null } {
  if (algorithm === 'EdDSA') {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return { privateKey, hash: null, cose: new Map<number, Cbor>([[1, 1], [3, -8], [-1, 6], [-2, bytes(publicKey.export({ format: 'jwk' }).x)]]) };
  }
  if (algorithm === 'RS256') {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { n, e } = publicKey.export({ format: 'jwk' });
    return { privateKey, hash: 'sha256', cose: new Map<number, Cbor>([[1, 3], [3, -257], [-1, bytes(n)], [-2, bytes(e)]]) };
  }
  const [curve, id, crv, hash] = algorithm === 'ES256' ? (['P-256', -7, 1, 'sha256'] as const) : (['P-384', -35, 2, 'sha384'] as const);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: curve });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, hash, cose: new Map<number, Cbor>([[1, 2], [3, id], [-1, crv], [-2, bytes(x)], [-3, bytes(y)]]) };
}

/** What a device or a false page does differently. */
export interface Behavior {
  origin?: string;
  rpId?: string;
  challenge?: string;
  type?: string;
  /** The page that asked was inside a page of another address. */
  crossOrigin?: boolean;
  /** False: the person touched the device, but it did not check who they are. */
  checkedPerson?: boolean;
  /** Null: the device does not name the person. */
  userId?: string | null;
  synced?: boolean;
  attestation?: { format: string; statement: Map<string, Cbor> };
  /** A statement of the maker of the device, signed with the key of this certificate (DER). */
  maker?: { certificate: Buffer; key: KeyObject };
}

export class SoftPasskey {
  readonly credentialId = randomBytes(32).toString('base64url');
  /** Uses so far. A synced passkey always says 0. */
  counter = 0;
  userId = '';
  private readonly key: ReturnType<typeof newKey>;

  constructor(
    private readonly origin: string,
    algorithm: Algorithm = 'ES256',
  ) {
    this.key = newKey(algorithm);
  }

  /** Answers the options of a registration. */
  register(options: { challenge: string; rp: { id?: string }; user: { id: string } }, behavior: Behavior = {}) {
    this.userId = Buffer.from(options.user.id, 'base64url').toString('utf8');
    const id = bytes(this.credentialId);
    const person = Buffer.concat([Buffer.alloc(16), Buffer.from([id.length >> 8, id.length & 255]), id, cbor(this.key.cose)]);
    const authData = Buffer.concat([this.deviceData(options.rp.id, behavior, 0x40), person]);
    const clientData = this.clientData('webauthn.create', options.challenge, behavior);
    const { maker } = behavior;
    const signed = maker && new Map<string, Cbor>([['alg', -7], ['sig', sign('sha256', Buffer.concat([authData, sha256(clientData)]), maker.key)], ['x5c', [maker.certificate]]]);
    const { format, statement } = signed ? { format: 'packed', statement: signed } : (behavior.attestation ?? { format: 'none', statement: new Map() });
    const attestationObject = cbor(new Map<string, Cbor>([['fmt', format], ['attStmt', statement], ['authData', authData]]));
    return this.answer({
      clientDataJSON: clientData.toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
      transports: ['internal', 'hybrid'],
    });
  }

  /** Answers the options of a sign-in or a confirmation. */
  use(options: { challenge: string; rpId?: string }, behavior: Behavior = {}) {
    const clientData = this.clientData('webauthn.get', options.challenge, behavior);
    const authData = this.deviceData(options.rpId, behavior);
    const { userId = this.userId } = behavior;
    return this.answer({
      clientDataJSON: clientData.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: sign(this.key.hash, Buffer.concat([authData, sha256(clientData)]), this.key.privateKey).toString('base64url'),
      ...(userId !== null && { userHandle: Buffer.from(userId).toString('base64url') }),
    });
  }

  private answer<Response extends object>(response: Response) {
    return { id: this.credentialId, rawId: this.credentialId, type: 'public-key', response, clientExtensionResults: {}, authenticatorAttachment: 'platform' };
  }

  private clientData(type: string, challenge: string, behavior: Behavior): Buffer {
    return Buffer.from(JSON.stringify({ type: behavior.type ?? type, challenge: behavior.challenge ?? challenge, origin: behavior.origin ?? this.origin, crossOrigin: behavior.crossOrigin ?? false }));
  }

  private deviceData(rpId: string | undefined, { rpId: otherRpId, checkedPerson = true, synced = false }: Behavior, more = 0): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(otherRpId ?? rpId ?? ''), Buffer.from([0x01 | (checkedPerson ? 0x04 : 0) | (synced ? 0x18 : 0) | more]), counter]);
  }
}
