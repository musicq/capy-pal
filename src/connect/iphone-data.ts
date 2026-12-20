import { isTimezone } from '../lib/time.ts';
import { validDate } from './tool-spec.ts';

export type PhoneEvent = { title: string; calendar: string; start: string; end: string; allDay: boolean };
export type PhoneReminder = { id: string; title: string; list: string; due?: string };
export type HealthDay = { day: string; steps?: number; sleepMinutes?: number };
type Section<T> = { items: T[]; truncated: boolean };
export interface PhoneSnapshot {
  timezone: string;
  capturedAt: string;
  from: string;
  until: string;
  calendar?: Section<PhoneEvent>;
  reminders?: Section<PhoneReminder>;
  health?: { sharesSteps: boolean; sharesSleep: boolean; days: HealthDay[] };
}
export type PhoneWrite =
  | { kind: 'event'; title: string; start: string; end: string }
  | { kind: 'reminder'; title: string; due?: string }
  | { kind: 'complete'; reminderId: string };

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export function instant(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(v) &&
    validDate(v.slice(0, 10)) &&
    Number.isFinite(Date.parse(v))
  );
}
const label = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512;
const count = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
function section<T>(v: unknown, read: (row: unknown) => T): Section<T> {
  if (!isObject(v) || typeof v.truncated !== 'boolean' || !Array.isArray(v.items) || v.items.length > 200)
    throw new Error('invalid section');
  return { items: v.items.map(read), truncated: v.truncated };
}
/** Rebuild a bounded payload from the allowed fields. Neither identity nor access grants come from a JSON user ID. */
export function readSnapshot(v: unknown): PhoneSnapshot {
  if (
    !isObject(v) ||
    !label(v.timezone) ||
    !isTimezone(v.timezone) ||
    !instant(v.capturedAt) ||
    !instant(v.from) ||
    !instant(v.until) ||
    Date.parse(v.until) <= Date.parse(v.from)
  )
    throw new Error('invalid interval');
  const result: PhoneSnapshot = { timezone: v.timezone, capturedAt: v.capturedAt, from: v.from, until: v.until };
  if (v.calendar !== undefined)
    result.calendar = section(v.calendar, row => {
      if (
        !isObject(row) ||
        !label(row.title) ||
        !label(row.calendar) ||
        !instant(row.start) ||
        !instant(row.end) ||
        typeof row.allDay !== 'boolean'
      )
        throw new Error('invalid event');
      return { title: row.title, calendar: row.calendar, start: row.start, end: row.end, allDay: row.allDay };
    });
  if (v.reminders !== undefined)
    result.reminders = section(v.reminders, row => {
      if (
        !isObject(row) ||
        !label(row.id) ||
        !label(row.title) ||
        !label(row.list) ||
        (row.due !== undefined && !instant(row.due) && !(typeof row.due === 'string' && validDate(row.due)))
      )
        throw new Error('invalid reminder');
      return { id: row.id, title: row.title, list: row.list, ...(row.due && { due: row.due }) };
    });
  if (v.health !== undefined) {
    const health = v.health;
    if (!isObject(health)) throw new Error('invalid health summary');
    const { sharesSteps, sharesSleep, days } = health;
    if (
      typeof sharesSteps !== 'boolean' ||
      typeof sharesSleep !== 'boolean' ||
      !(sharesSteps || sharesSleep) ||
      !Array.isArray(days) ||
      days.length > 7
    )
      throw new Error('invalid health window');
    result.health = {
      sharesSteps,
      sharesSleep,
      days: days.map((day: unknown) => {
        if (
          !isObject(day) ||
          typeof day.day !== 'string' ||
          !validDate(day.day) ||
          (day.steps !== undefined && (!sharesSteps || !count(day.steps, 1_000_000))) ||
          (day.sleepMinutes !== undefined && (!sharesSleep || !count(day.sleepMinutes, 1500)))
        )
          throw new Error('invalid health day');
        return {
          day: day.day,
          ...(day.steps !== undefined && { steps: day.steps }),
          ...(day.sleepMinutes !== undefined && { sleepMinutes: day.sleepMinutes }),
        };
      }),
    };
  }
  return result;
}
