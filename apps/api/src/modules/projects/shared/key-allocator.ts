import { Prisma } from "@prisma/client";

/**
 * Atomically reserves `count` consecutive keys on the project's shared epic/spec counter
 * (UPDATE ... SET next_key_number = next_key_number + count RETURNING). The row lock taken by the
 * UPDATE serializes concurrent allocations until the transaction ends.
 */
export async function allocateProjectKeys(
  tx: Prisma.TransactionClient,
  projectId: string,
  count = 1,
): Promise<string[]> {
  if (!Number.isInteger(count) || count < 1) throw new Error("count must be a positive integer");
  const project = await tx.project.update({
    where: { id: projectId },
    data: { next_key_number: { increment: count } },
    select: { key: true, next_key_number: true },
  });
  const start = project.next_key_number - count;
  return Array.from({ length: count }, (_, i) => `${project.key}-${start + i}`);
}
