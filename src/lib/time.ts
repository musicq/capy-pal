/** Time as the user reads it and writes it. No dependency: Intl knows the time zones. */

export function isTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock fields of an instant in a zone. */
function wall(at: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  }).formatToParts(at);
  const get = (type: string) => parts.find(p => p.type === type)!.value;
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: get('weekday'),
  };
}

/** Minutes east of UTC in a zone at an instant. */
function offsetMinutes(at: Date, timezone: string): number {
  const w = wall(at, timezone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

const pad = (n: number) => String(n).padStart(2, '0');

export function localSlot(at: Date, timezone: string) {
  const w = wall(at, timezone);
  return { date: `${w.year}-${pad(w.month)}-${pad(w.day)}`, hour: w.hour, minute: w.hour * 60 + w.minute };
}

/** The local day an instant falls in: its date, and where it starts and ends. */
export function localDay(at: Date, timezone: string): { date: string; from: Date; to: Date } {
  const { date } = localSlot(at, timezone);
  const from = parseTime(`${date}T00:00`, timezone)!;
  // a day is 23 or 25 hours long twice a year in some zones; the budget counted over it can live with that
  return { date, from, to: new Date(+from + 86_400_000) };
}

function utcOffset(at: Date, timezone: string): string {
  const off = offsetMinutes(at, timezone);
  const abs = Math.abs(off);
  return `UTC${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** `2026-11-29 Sun 14:05 (UTC+08:00)`: a time to plan with, such as when a reminder is due. */
export function describeTime(at: Date, timezone: string): string {
  const w = wall(at, timezone);
  return `${w.year}-${pad(w.month)}-${pad(w.day)} ${w.weekday} ${pad(w.hour)}:${pad(w.minute)} (${utcOffset(at, timezone)})`;
}

/**
 * `2026-11-29 Sun (UTC+08:00)`: what day a turn is told it is. The minute is left to the stamp on the turn's last
 * message, so what sits before the conversation changes once a day and the provider's prefix cache keeps hitting.
 */
export function describeDay(at: Date, timezone: string): string {
  const w = wall(at, timezone);
  return `${w.year}-${pad(w.month)}-${pad(w.day)} ${w.weekday} (${utcOffset(at, timezone)})`;
}

/** `11-29 14:05`: stamped on the user's earlier messages. */
export function stamp(at: Date, timezone: string): string {
  const w = wall(at, timezone);
  return `${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}`;
}

/**
 * A time the model wrote, as an instant. With an offset or `Z` it is exact; without one ("2026-11-30T09:00") it is
 * wall-clock time in `timezone`. Undefined when it can't be read, or has no offset and there is no zone to read it in.
 */
export function parseTime(text: string, timezone?: string | null): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
    text.trim(),
  );
  if (!m) return undefined;
  if (m[7]) {
    const exact = new Date(text.trim().replace(' ', 'T'));
    return Number.isNaN(exact.getTime()) ? undefined : exact;
  }
  if (!timezone) return undefined;
  const asUtc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0));
  // the zone's offset at that wall-clock time: guess with the offset at the UTC reading, then correct once (DST edges)
  let at = asUtc - offsetMinutes(new Date(asUtc), timezone) * 60_000;
  at = asUtc - offsetMinutes(new Date(at), timezone) * 60_000;
  return new Date(at);
}
