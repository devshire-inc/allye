import { addDays } from "../model/classify";

/**
 * "Next week" is the coming Monday: strictly after `today` (on a Monday it is +7 days). Pure, calendar-safe.
 * 0 = Sunday ... 6 = Saturday from the UTC day of the ISO date.
 */
export function nextWeekDate(today: string): string {
  const [y, m, d] = today.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const ahead = ((8 - dow) % 7) || 7;
  return addDays(today, ahead);
}
