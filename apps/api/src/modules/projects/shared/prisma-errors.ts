import { Prisma } from "@prisma/client";

/** True when `error` is a unique-constraint violation (P2002) touching any of `fields`. */
export function isUniqueViolation(error: unknown, ...fields: string[]): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return false;
  if (fields.length === 0) return true;
  const target = (error.meta as { target?: unknown } | undefined)?.target;
  const targets = Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : [];
  return fields.some((field) => targets.some((t) => t === field || t.includes(field)));
}
