import { createHash } from 'node:crypto';
import { fail, ok, str, type Tool } from '../agent/tools.ts';
import { post, type GoogleApi } from './google.ts';
import { outside, pageToken, spec, stringField, validDate } from './tool-spec.ts';

type When = { dateTime?: string; date?: string };
interface Event {
  id: string;
  summary?: string;
  start: When;
  end: When;
  location?: string;
  status?: string;
  transparency?: string;
  attendees?: { self?: boolean; responseStatus?: string }[];
}
const events = '/calendars/primary/events';
const instant = (s: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(s) &&
  validDate(s.slice(0, 10)) &&
  Number.isFinite(Date.parse(s));

function list(api: GoogleApi, start: string, end: string, token?: string, max = 30) {
  const q = new URLSearchParams({
    timeMin: start,
    timeMax: end,
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: String(max),
    fields: 'nextPageToken,items(id,summary,start,end,location,status,transparency,attendees(self,responseStatus))',
  });
  if (token) q.set('pageToken', token);
  return api.json<{ items?: Event[]; nextPageToken?: string }>(`${events}?${q}`);
}

const rangeFields = {
  start: stringField('Start time with a time zone offset, e.g. 2026-12-01T09:00:00+08:00.'),
  end: stringField('End time (exclusive), also with an offset.'),
};

export function calendarTools(api: GoogleApi): Tool[] {
  const create = (invite: boolean): Tool => ({
    spec: spec(
      invite ? 'calendar_invite' : 'calendar_create',
      invite
        ? 'Create a meeting on the primary calendar and send invitations to every guest. Tell the user the time, place, title and each recipient; like sending mail, it waits for their approval.'
        : 'Create an event on the user’s primary calendar for them alone. To invite others use calendar_invite. For an all-day event give start/end as YYYY-MM-DD, with end the next day or later.',
      {
        title: stringField('Event title'),
        ...rangeFields,
        location: stringField('Location, optional'),
        ...(invite && {
          guests: { type: 'array', items: { type: 'string' }, description: 'Email address of each guest' },
        }),
      },
      ['title', 'start', 'end', ...(invite ? ['guests'] : [])],
      invite ? 'send_as_user' : 'reversible_write',
    ),
    async run(ctx, args) {
      const title = str(args.title),
        start = str(args.start),
        end = str(args.end);
      if (!title || !start || !end) return fail('A title, start and end are needed.');
      const allDay = validDate(start) && validDate(end);
      if ((!allDay && !(instant(start) && instant(end))) || Date.parse(end) <= Date.parse(start))
        return fail('Give a valid start and end, with the end after the start.');
      const guests = args.guests;
      if (!invite && guests !== undefined) return fail('To invite others, use calendar_invite.');
      if (
        invite &&
        (!Array.isArray(guests) ||
          !guests.length ||
          !guests.every(v => typeof v === 'string' && /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(v)))
      )
        return fail('An email address is needed for each guest.');
      // Google accepts lowercase hexadecimal IDs. Replaying this tool call cannot create a second meeting.
      const id = createHash('sha256')
        .update(ctx.userId + ':' + ctx.key)
        .digest('hex');
      const body = {
        id,
        summary: title,
        start: allDay ? { date: start } : { dateTime: start },
        end: allDay ? { date: end } : { dateTime: end },
        location: str(args.location),
        ...(invite ? { attendees: (guests as string[]).map(email => ({ email })) } : { visibility: 'private' }),
      };
      const res = await api.call(events + (invite ? '?sendUpdates=all' : ''), post(body));
      if (!res.ok) {
        const failure = await api.refused(res, events);
        if (failure.status !== 409 || failure.reason !== 'duplicate') throw failure;
      }
      await res.body?.cancel();
      return ok(
        `Event created (${id}).` + (invite ? ' Google has the request to send invitations to the guests.' : ''),
      );
    },
  });
  return [
    {
      spec: spec(
        'calendar_list',
        'List the primary calendar’s events in a time range, including all-day and recurring ones.',
        { ...rangeFields, pageToken },
        ['start', 'end'],
      ),
      async run(_ctx, args) {
        const start = str(args.start) ?? '',
          end = str(args.end) ?? '';
        if (!instant(start) || !instant(end) || Date.parse(end) <= Date.parse(start))
          return fail('A start and end with time zone offsets are needed, with the end after the start.');
        const page = await list(api, start, end, str(args.pageToken));
        return outside({ nextPageToken: page.nextPageToken, items: page.items ?? [] });
      },
    },
    create(false),
    create(true),
  ];
}

export async function calendarNotices(api: GoogleApi, now: Date) {
  const at = now.getTime();
  const upcoming: Event[] = [];
  let token: string | undefined;
  do {
    const page = await list(api, now.toISOString(), new Date(at + 86_400_000).toISOString(), token, 250);
    upcoming.push(
      ...(page.items ?? []).filter(
        e =>
          e.start?.dateTime &&
          e.end?.dateTime &&
          e.status !== 'cancelled' &&
          e.transparency !== 'transparent' &&
          !e.attendees?.some(a => a.self && a.responseStatus === 'declined'),
      ),
    );
    token = page.nextPageToken;
  } while (token);
  const notices: { key: string[]; text: string }[] = [];
  const line = (e: Event) => `${e.start.dateTime} to ${e.end.dateTime}, ${(e.summary ?? 'untitled').slice(0, 300)}`;
  const key = (e: Event) => JSON.stringify([e.id, Date.parse(e.start.dateTime!)]);
  // singleEvents + orderBy=startTime orders recurring instances and events across pages.
  for (const [i, e] of upcoming.entries()) {
    const start = Date.parse(e.start.dateTime!),
      end = Date.parse(e.end.dateTime!);
    if (end <= at) continue;
    if (start > at && start <= at + 600_000)
      notices.push({ key: ['soon', key(e)], text: `Remind the user of an event about to start: ${line(e)}` });
    for (let j = i + 1; j < upcoming.length; j++) {
      const next = upcoming[j]!;
      if (Date.parse(next.start.dateTime!) >= end) break;
      if (Date.parse(next.end.dateTime!) <= at) continue;
      notices.push({
        key: ['overlap', ...[key(e), key(next)].toSorted()],
        text: `Tell the user these two events overlap:\n${line(e)}\n${line(next)}`,
      });
    }
  }
  return notices;
}
