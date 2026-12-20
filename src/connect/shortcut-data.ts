import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { isObject, readSnapshot, type HealthDay, type PhoneSnapshot } from './iphone-data.ts';
import { validDate } from './tool-spec.ts';

export const sources = ['calendar', 'reminders', 'steps', 'sleep'] as const;
export type ShortcutSettings = Record<(typeof sources)[number] | 'notify', boolean> & { notifications?: boolean };
export function settings(value: unknown): ShortcutSettings {
  if (!isObject(value) || ![...sources, 'notifications'].some(k => value[k] === true))
    throw new Error('Choose at least one thing to share.');
  const copy = {} as ShortcutSettings;
  for (const key of [...sources, 'notify'] as const) {
    if (typeof value[key] !== 'boolean') throw new Error('The sharing options are malformed.');
    copy[key] = value[key];
  }
  if (value.notifications !== undefined && typeof value.notifications !== 'boolean')
    throw new Error('The notification option is malformed.');
  if (value.notifications) copy.notifications = true;
  return copy;
}

// Shortcuts' Combine Text emits one JSON dictionary per row, separated by commas.
// Bracketing also preserves zero and one result without Shortcuts coercing them into a scalar.
function rows(input: unknown, enabled: boolean, max: number): Record<string, unknown>[] {
  if (typeof input !== 'string' || (!enabled && input !== ''))
    throw new Error('The data does not match what is shared.');
  const list: unknown = JSON.parse('[' + input + ']');
  if (!Array.isArray(list) || list.length > max || !list.every(isObject)) throw new Error('The records are malformed.');
  return list;
}
function shortText(input: unknown) {
  if (typeof input !== 'string') throw new Error('The text is malformed.');
  return input.slice(0, 240) || 'Untitled';
}
const canonical = (v: unknown) => JSON.stringify(v);
const ordered = <T>(list: T[], order: (row: T) => string) =>
  list.toSorted((a, b) => {
    const x = order(a),
      y = order(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
export function shortcutSnapshot(body: Record<string, unknown>, prefs: ShortcutSettings): PhoneSnapshot {
  const calendar = rows(body.calendar, prefs.calendar, 201).map(r => {
    if (!['1', '0'].includes(String(r.allDay))) throw new Error('The all-day flag is malformed.');
    return {
      title: shortText(r.title),
      calendar: shortText(r.calendar),
      start: r.start,
      end: r.end,
      allDay: String(r.allDay) === '1',
    };
  });
  const reminders = rows(body.reminders, prefs.reminders, 201).map(r => {
    const title = shortText(r.title),
      list = shortText(r.list);
    const id = createHash('sha256')
      .update(canonical([list, title, r.due]))
      .digest('hex');
    if (typeof r.due !== 'string') throw new Error('The reminder date is malformed.');
    return { id, title, list, ...(r.due ? { due: r.due } : {}) };
  });
  const days = new Map<string, HealthDay>();
  for (const [source, metric] of [
    ['steps', 'steps'],
    ['sleep', 'sleepMinutes'],
  ] as const) {
    for (const r of rows(body[source], prefs[source], 8)) {
      if (typeof r.day !== 'string' || !validDate(r.day) || !/^\d+$/.test(String(r.value)))
        throw new Error('The health summary is malformed.');
      const day = days.get(r.day) ?? { day: r.day };
      if (day[metric] !== undefined) throw new Error('A daily health summary is repeated.');
      day[metric] = Number(r.value);
      days.set(r.day, day);
    }
  }
  const timezone = body.timezone;
  if (typeof timezone !== 'string' || typeof body.capturedAt !== 'string')
    throw new Error('The capture time is missing.');
  const endDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(body.capturedAt));
  const startDay = new Date(Date.parse(endDay) - 6 * 86400000).toISOString().slice(0, 10);
  return readSnapshot({
    timezone,
    capturedAt: body.capturedAt,
    from: body.from,
    until: body.until,
    ...(prefs.calendar && {
      calendar: {
        items: ordered(calendar, r => String(r.start) + canonical(r)).slice(0, 200),
        truncated: calendar.length > 200,
      },
    }),
    ...(prefs.reminders && {
      reminders: {
        items: ordered(reminders, r => (r.due || '9999') + r.id).slice(0, 200),
        truncated: reminders.length > 200,
      },
    }),
    ...((prefs.steps || prefs.sleep) && {
      health: {
        sharesSteps: prefs.steps,
        sharesSleep: prefs.sleep,
        days: ordered(
          [...days.values()].filter(r => r.day >= startDay && r.day <= endDay),
          r => r.day,
        ),
      },
    }),
  });
}
export function changedSources(previous: PhoneSnapshot | null, current: PhoneSnapshot) {
  return (['calendar', 'reminders', 'health'] as const).filter(
    key => !isDeepStrictEqual(previous?.[key], current[key]),
  );
}
