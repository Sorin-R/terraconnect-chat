/** "45s", "3m 5s", "2h 10m" or "1.5d". */
export function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "–";
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const minutes = Math.round(s / 60);
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${(s / 86400).toFixed(1)}d`;
}

/** A local date as YYYY-MM-DD. */
export const isoDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The same time of day, whole days earlier. Counting in calendar days, because a day can have 23 or 25 hours. */
export const daysBefore = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - days, 12);
