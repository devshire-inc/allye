/** The address in any mix of capital letters; "_" and "%" are letters here, not wildcards of the search (ALY-94). */
export const sameAddress = (email: string) => ({ equals: email.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const });

interface AddressRows {
  findMany(args: {
    where: { email: ReturnType<typeof sameAddress>; status: { not: 'deleted' } };
    select: { email: true };
    take: number;
  }): PromiseLike<Array<{ email: string }>>;
}

/**
 * The row of a typed address (ALY-94): the exact one first; else the only live row that differs in capitals.
 * With two or more of those nobody is guessed. `find` reads one row by its stored address.
 */
export async function findByAddress<T extends object>(
  users: AddressRows,
  typed: string,
  find: (email: string) => PromiseLike<T | null>,
): Promise<T | null> {
  const exact = await find(typed);
  if (exact && (exact as { status?: string }).status !== 'deleted') return exact;
  const live = await users.findMany({ where: { email: sameAddress(typed), status: { not: 'deleted' } }, select: { email: true }, take: 2 });
  return live.length === 1 ? find(live[0].email) : exact;
}
