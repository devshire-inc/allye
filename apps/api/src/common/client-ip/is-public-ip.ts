import { isIP } from "node:net";

/**
 * ALY-226 BR-06: true only for a valid public unicast IPv4 or IPv6 address.
 * Private, loopback, link-local, unspecified, CGNAT, multicast, reserved,
 * broadcast, IPv4-mapped and zone-scoped values are all rejected.
 */
export function isPublicIp(ip: string | undefined): boolean {
  if (typeof ip !== "string" || ip.includes("%")) return false;
  const family = isIP(ip);
  if (family === 4) return isPublicV4(ip.split(".").map(Number));
  if (family === 6) return isPublicV6(ip);
  return false;
}

function isPublicV4(o: number[]): boolean {
  const [a, b] = o;
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n))) return false;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return a < 224;
}

/** Expand any textual IPv6 form (incl. an embedded dotted tail) to 16 bytes. */
function v6Bytes(ip: string): number[] | undefined {
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const parts = tail.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...rest];
  if (groups.length !== 8) return undefined;
  const bytes: number[] = [];
  for (const group of groups) {
    const value = parseInt(group, 16);
    if (Number.isNaN(value)) return undefined;
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

function isPublicV6(ip: string): boolean {
  const b = v6Bytes(ip);
  if (!b) return false;
  // First 80 bits zero: :: , ::1, IPv4-compatible and IPv4-mapped (::ffff:a.b.c.d).
  if (b.slice(0, 10).every((n) => n === 0)) return false;
  if (b[0] === 0xff) return false; // ff00::/8 multicast
  if ((b[0] & 0xfe) === 0xfc) return false; // fc00::/7 ULA
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return false; // fe80::/10 link-local
  return true;
}
