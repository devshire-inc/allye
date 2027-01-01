/** Page references: a UUID, a short id or a page address. An address is only read, never opened. */
import { isIPv6 } from 'node:net';
import { baseUrlProblem } from '../config.ts';
import { isUuid } from '../tools/action-tool.ts';

const SHORT_ID = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz]{10}$/;
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9]{0,15}$/;
const SPEC_KEY = /^[A-Za-z][A-Za-z0-9]{1,9}-\d{1,9}$/;
const URL_SPACES: readonly string[] = ['~me', '_company'];
const MAX_REFERENCE = 2048;
const PAGE_FORMS = 'a page UUID, a 10-character short id or a full page URL';
// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const UNSAFE = /[\s\x00-\x1f\x7f-\x9f\\]/;

export const isSpaceRef = (value: string): boolean => isUuid(value) || URL_SPACES.includes(value) || PROJECT_KEY.test(value);
export const isProjectRef = (value: string): boolean => isUuid(value) || PROJECT_KEY.test(value);
export const isSpecRef = (value: string): boolean => isUuid(value) || SPEC_KEY.test(value);

interface Address {
  /** `scheme://host[:port]` */
  origin: string;
  path: string;
  hasUserInfo: boolean;
}

/**
 * The parts of `scheme://…`, or `undefined` when the host or the port makes no sense. Nothing is repaired, as
 * `URL` would do with dot segments or escapes: only the exact shape of a page address is accepted.
 */
function split(address: string): Address | undefined {
  const [, scheme = '', authority = '', path = ''] = /^([^:]+):\/\/([^/?#]*)([^?#]*)/.exec(address) ?? [];
  const at = authority.lastIndexOf('@');
  const hostAndPort = authority.slice(at + 1);
  let host: string;
  let port: string;
  if (/[[\]]/.test(authority)) {
    const bracketed = /^\[([^[\]]*)\](?::(.*))?$/.exec(hostAndPort);
    host = bracketed?.[1] ?? '';
    port = bracketed?.[2] ?? '';
    if (!isIPv6(host)) return undefined;
  } else {
    const colon = hostAndPort.indexOf(':');
    host = colon < 0 ? hostAndPort : hostAndPort.slice(0, colon);
    port = colon < 0 ? '' : hostAndPort.slice(colon + 1);
  }
  if (port && !(/^\d+$/.test(port) && Number(port) <= 65_535)) return undefined;
  const netloc = port ? `${host.toLowerCase()}:${Number(port)}` : host.toLowerCase();
  return { origin: `${scheme.toLowerCase()}://${netloc}`, path, hasUserInfo: at >= 0 };
}

function pageOfAddress(value: string, baseUrl: string): string {
  const configured = baseUrl.trim();
  const base = configured && !baseUrlProblem(configured) ? split(configured) : undefined;
  if (!base) {
    throw new Error(
      "Page URLs are not accepted because no knowledge base URL is configured. Pass the page's UUID or its " +
        '10-character short id instead.',
    );
  }
  const prefix = base.path.replace(/\/+$/, '');
  const expected = `${base.origin}${prefix}`;
  const foreign =
    `The page URL does not belong to this knowledge base. Expected a URL under ${expected}; or pass the page's UUID ` +
    'or short id.';
  const wrongShape =
    `The page URL must look like ${expected}/kb/<space>/<title>-<short_id> (or /kb/<space>/<short_id>). Pass the ` +
    "page's UUID or short id instead.";
  if (UNSAFE.test(value)) throw new Error(wrongShape);
  const address = split(value);
  if (!address) {
    throw new Error(`The page URL is not valid. Pass the page's UUID, its short id or a page URL under ${expected}.`);
  }
  if (address.origin !== base.origin || address.hasUserInfo) throw new Error(foreign);
  if (prefix && !address.path.startsWith(`${prefix}/`)) throw new Error(foreign);
  const [, space = '', last = ''] = /^\/kb\/([^/]+)\/([^/]+)$/.exec(address.path.slice(prefix.length)) ?? [];
  const spaceKey = space.replace(/%([0-9a-fA-F]{2})/g, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const shortId = last.slice(last.lastIndexOf('-') + 1);
  // Titles and short ids are plain ASCII, so an escape in the last part is never genuine.
  const isPage = (URL_SPACES.includes(spaceKey) || PROJECT_KEY.test(spaceKey)) && !/%[0-9a-fA-F]{2}/.test(last);
  if (!isPage || !SHORT_ID.test(shortId)) throw new Error(wrongShape);
  return shortId;
}

/** The UUID or short id to send to the API. An error never repeats the reference that it refuses. */
export function parsePageReference(value: string, baseUrl: string): string {
  const text = value.trim();
  if (!text || [...text].length > MAX_REFERENCE) throw new Error(`A page must be given as ${PAGE_FORMS}.`);
  if (isUuid(text) || SHORT_ID.test(text)) return text;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) return pageOfAddress(text, baseUrl);
  throw new Error(`The page reference is not valid. Use ${PAGE_FORMS}.`);
}
