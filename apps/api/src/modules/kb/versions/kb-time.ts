import { Prisma } from "@prisma/client";

/**
 * The ONE definition of "now" for every kb timestamp column written by application SQL
 * (`started_at`, `last_save_at`, `closed_at`, `updated_at`, event `at`): the database clock as a UTC
 * `timestamp(3)` value, independent of the session TimeZone (README of 202610111900_kb_core: the
 * comparisons against clock_timestamp() assume UTC). Use it once per statement and reuse the value
 * (a CTE) when several columns must be equal.
 */
export const NOW_UTC = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;
