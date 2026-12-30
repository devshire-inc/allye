/**
 * Stand-in for `user.findFirst` / `user.updateMany` with the pending-signup `where` (ALY-301 D-05): evaluates the
 * conditions against one account. Not a database: it only understands the clauses that rule uses.
 */
export const OWN = 'own';
/** One membership: [who owns the organization (OWN: the account itself), membership status]. */
export type Membership = [owner: string, status: string];
export interface Account {
  status: string;
  memberships: Membership[];
}

export function matchesAccount(account: Account, userId: string, where: any): boolean {
  if (where.id !== userId || where.status !== account.status) return false;
  const holds = (clause: any, [owner, status]: Membership): boolean => {
    if (clause.OR) return clause.OR.some((one: any) => holds(one, [owner, status]));
    const ownerId = owner === OWN ? userId : owner;
    const wanted = clause.tenant.user_id;
    return (
      (clause.status.in ? clause.status.in.includes(status) : clause.status === status) &&
      (wanted.not ? ownerId !== wanted.not : ownerId === wanted)
    );
  };
  const { some, every } = where.tenant_users;
  return account.memberships.some((m) => holds(some, m)) && account.memberships.every((m) => holds(every, m));
}
