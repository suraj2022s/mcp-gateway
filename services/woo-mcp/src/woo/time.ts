/**
 * Store-timezone arithmetic.
 *
 * This file exists because "what orders came in today" is the single most
 * demo-critical question, and it is wrong by five and a half hours for an
 * Indian store if you reason in UTC.
 *
 * The facts that force this design:
 *
 *  - A fresh WordPress install has no timezone set and behaves as UTC. We set
 *    the store to a real zone during bootstrap so this path is exercised rather
 *    than hidden.
 *  - WooCommerce REST interprets `after`/`before` as SITE-LOCAL time unless you
 *    pass `dates_are_gmt=true`, in which case they are UTC. We always compute
 *    an explicit UTC window and pass that flag, so the meaning of the query
 *    never depends on a server-side option we did not set.
 *  - An unencoded `+05:30` in a query string decodes to a space, so we never
 *    emit offset suffixes. UTC instants formatted without a suffix, plus
 *    `dates_are_gmt=true`, avoid the problem entirely.
 *
 * No date library: Intl has everything needed, and a dependency here would be
 * one more thing to justify in a walkthrough.
 */

export type Period = 'today' | 'yesterday' | 'last_7_days' | 'last_30_days' | 'this_month';

export interface Window {
  /** Inclusive start, as a UTC instant. */
  startUtc: Date;
  /** Exclusive end, as a UTC instant. */
  endUtc: Date;
  /** Human-readable local description, echoed back to the model. */
  description: string;
}

/**
 * Offset of `tz` from UTC at instant `at`, in milliseconds.
 *
 * Trick: format the instant in the target zone, then re-read those wall-clock
 * fields as if they were UTC. The difference is the offset. Works for any zone
 * including half-hour offsets like Asia/Kolkata.
 */
function zoneOffsetMs(tz: string, at: Date): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(at)) {
    if (part.type !== 'literal') p[part.type] = part.value;
  }
  // hour can come back as "24" at midnight in some ICU versions.
  const hour = Number(p.hour) % 24;
  const asIfUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    hour,
    Number(p.minute),
    Number(p.second),
  );
  return asIfUtc - at.getTime();
}

/** The wall-clock calendar date in `tz` at instant `at`, as {y, m, d}. */
function zonedDateParts(tz: string, at: Date): { y: number; m: number; d: number } {
  // en-CA formats as YYYY-MM-DD, which is unambiguous to split.
  const s = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

/**
 * The UTC instant of a given wall-clock time in `tz`.
 *
 * Resolved in two passes because the offset itself depends on the instant: the
 * first guess picks an offset, and if applying it lands on the other side of a
 * DST transition the second pass corrects it. Asia/Kolkata has no DST, but a
 * platform claiming to handle timezones should not be wrong in Europe.
 */
function zonedWallClockToUtc(
  tz: string,
  y: number,
  m: number,
  d: number,
  hh = 0,
  mm = 0,
  ss = 0,
): Date {
  const naive = Date.UTC(y, m - 1, d, hh, mm, ss);
  const firstOffset = zoneOffsetMs(tz, new Date(naive));
  let ts = naive - firstOffset;
  const secondOffset = zoneOffsetMs(tz, new Date(ts));
  if (secondOffset !== firstOffset) ts = naive - secondOffset;
  return new Date(ts);
}

/** Midnight-to-midnight in `tz` for the day `dayOffset` days from today. */
function zonedDay(tz: string, now: Date, dayOffset: number): { startUtc: Date; endUtc: Date; label: string } {
  const { y, m, d } = zonedDateParts(tz, now);
  // Shift the calendar date using a UTC anchor so month and year roll over
  // correctly, then read the shifted date back.
  const anchor = new Date(Date.UTC(y, m - 1, d));
  anchor.setUTCDate(anchor.getUTCDate() + dayOffset);
  const sy = anchor.getUTCFullYear();
  const sm = anchor.getUTCMonth() + 1;
  const sd = anchor.getUTCDate();

  const startUtc = zonedWallClockToUtc(tz, sy, sm, sd, 0, 0, 0);
  const endUtc = zonedWallClockToUtc(tz, sy, sm, sd + 1, 0, 0, 0);
  const label = `${sy}-${String(sm).padStart(2, '0')}-${String(sd).padStart(2, '0')}`;
  return { startUtc, endUtc, label };
}

/** Resolve a named period into an explicit UTC window. */
export function resolvePeriod(period: Period, tz: string, now: Date = new Date()): Window {
  switch (period) {
    case 'today': {
      const { startUtc, endUtc, label } = zonedDay(tz, now, 0);
      return { startUtc, endUtc, description: `${label} (today in ${tz})` };
    }
    case 'yesterday': {
      const { startUtc, endUtc, label } = zonedDay(tz, now, -1);
      return { startUtc, endUtc, description: `${label} (yesterday in ${tz})` };
    }
    case 'last_7_days': {
      const start = zonedDay(tz, now, -6);
      const end = zonedDay(tz, now, 0);
      return {
        startUtc: start.startUtc,
        endUtc: end.endUtc,
        description: `${start.label} to ${end.label} inclusive (${tz})`,
      };
    }
    case 'last_30_days': {
      const start = zonedDay(tz, now, -29);
      const end = zonedDay(tz, now, 0);
      return {
        startUtc: start.startUtc,
        endUtc: end.endUtc,
        description: `${start.label} to ${end.label} inclusive (${tz})`,
      };
    }
    case 'this_month': {
      const { y, m } = zonedDateParts(tz, now);
      const startUtc = zonedWallClockToUtc(tz, y, m, 1, 0, 0, 0);
      const endUtc = zonedWallClockToUtc(tz, y, m + 1, 1, 0, 0, 0);
      return {
        startUtc,
        endUtc,
        description: `${y}-${String(m).padStart(2, '0')} month to date (${tz})`,
      };
    }
    default: {
      const exhaustive: never = period;
      throw new Error(`unknown period ${String(exhaustive)}`);
    }
  }
}

/**
 * Format a UTC instant the way WooCommerce REST wants it alongside
 * `dates_are_gmt=true`: ISO 8601 with no zone suffix.
 *
 * Deliberately NOT `toISOString()`, whose trailing `Z` is a zone designator we
 * do not want in a query parameter.
 */
export function toWooDateParam(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, '');
}

/** Parse a user-supplied date. Accepts a bare date or a full ISO instant. */
export function parseUserDate(value: string, tz: string, endOfDay = false): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    // A bare date means a wall-clock day in the store's zone, not UTC.
    return endOfDay
      ? zonedWallClockToUtc(tz, y, m, d + 1, 0, 0, 0)
      : zonedWallClockToUtc(tz, y, m, d, 0, 0, 0);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`could not parse date ${JSON.stringify(value)}; use YYYY-MM-DD or a full ISO 8601 instant`);
  }
  return parsed;
}

/** Render a UTC instant as local wall-clock text, for output the model reads. */
export function toLocalDisplay(d: Date, tz: string): string {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(d)) {
    if (part.type !== 'literal') p[part.type] = part.value;
  }
  const hour = String(Number(p.hour) % 24).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day} ${hour}:${p.minute}`;
}
