import { dcrSourceKey } from '../../modules/oauth/oauth-dcr-limits.middleware.js';
import { findByAddress } from '../../modules/users/infrastructure/same-address.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { normalizeWaitlistEmail } from '../waitlist/email-normalize.js';

export interface CodeAccount {
  id: string;
  /** The stored address, which may differ from the typed one in capitals. */
  email: string;
  sessions_valid_from: Date | null;
}

/** The live account of a typed address, found as the sign-in does: the exact address, else the only one in other capitals. */
export function findCodeAccount(prisma: PrismaService, typed: string): Promise<CodeAccount | null> {
  return findByAddress(prisma.user, typed.trim(), (email) =>
    prisma.user.findFirst({
      where: { email, status: { not: 'deleted' } },
      select: { id: true, email: true, sessions_valid_from: true },
    }),
  );
}

/** Where a code for an address without an account goes. */
export function typedAddress(typed: string): string {
  return normalizeWaitlistEmail(typed)?.email ?? typed.trim().toLowerCase();
}

/** One key for all spellings of a mailbox. For limits and logs only, never to find an account. */
export function mailboxKey(address: string): string {
  const key = normalizeWaitlistEmail(address)?.identityKey ?? address.trim().normalize('NFKC').toLowerCase();
  return key.replace(/@googlemail\.com$/, '@gmail.com');
}

/** What counts as one network address: an IPv4 address or an IPv6 /64, which also belongs to a /48. */
export function networkKeys(ip: string | undefined): { address: string; site: string | null } {
  const address = dcrSourceKey(ip);
  return { address, site: address.endsWith('::/64') ? `${address.split(':').slice(0, 3).join(':')}::/48` : null };
}
