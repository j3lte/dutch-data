import { dayAt } from "../../lib/dates.ts";

/** The Europe/Amsterdam calendar day of a UTC timestamp ("2026-12-03T23:30:00Z" is 2026-12-04); null when absent or unreadable. */
export function dayOfIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : dayAt(ms);
}
