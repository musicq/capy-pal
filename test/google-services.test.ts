import { describe, expect, it } from 'vitest';
import type { Tool } from '../src/agent/tools.ts';
import { calendarNotices, calendarTools } from '../src/connect/calendar.ts';
import { driveTools } from '../src/connect/drive.ts';
import { createGoogle } from '../src/connect/google.ts';
import { contactTools, taskTools } from '../src/connect/organizer.ts';

const now = new Date('2026-11-29T09:00:00Z');
const ctx = { userId: 'u1', turnId: 't1', key: 't1:1:0', background: false, now };
function client(respond: (url: URL, init?: RequestInit) => Response) {
  const google = createGoogle({
    clientId: 'test',
    clientSecret: 'test',
    redirectUri: 'test',
    fetch: async (input, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer mine');
      return respond(new URL(String(input)), init);
    },
  });
  return (name: Parameters<typeof google.api>[0]) => google.api(name, async () => 'mine');
}
const run = (tools: Tool[], name: string, args: Record<string, unknown>) =>
  tools.find(t => t.spec.name === name)!.run(ctx, args);

describe('Google service tools', () => {
  it('reads a named sheet without a computer and preserves all tabs when choosing a range', async () => {
    const seen: string[] = [];
    const api = client(u => {
      seen.push(decodeURIComponent(u.pathname));
      if (u.hostname === 'www.googleapis.com')
        return Response.json({ id: 'sheet1', mimeType: 'application/vnd.google-apps.spreadsheet', name: 'Budget' });
      if (u.pathname.endsWith('/sheet1'))
        return Response.json({ sheets: [{ properties: { title: 'Overview' } }, { properties: { title: "Amy's" } }] });
      expect(decodeURIComponent(u.pathname)).toBe("/v4/spreadsheets/sheet1/values/'Amy''s'!B2:C3");
      return Response.json({
        values: [
          ['Income', 'Spending'],
          ['20', '10'],
        ],
      });
    });
    const tools = driveTools(api('drive'), api('sheets'), async () => undefined);
    const result = await run(tools, 'drive_read', { id: 'sheet1', sheet: "Amy's", range: 'B2:C3' });
    expect(JSON.parse(result.content)).toMatchObject({
      sheets: ['Overview', "Amy's"],
      values: [
        ['Income', 'Spending'],
        ['20', '10'],
      ],
    });
    expect(result.external).toBe(true);
    expect((await run(tools, 'drive_read', { id: 'sheet1', range: 'A1:ZZ9999' })).isError).toBe(true);
    const count = seen.length;
    expect((await run(tools, 'drive_download', { id: 'sheet1' })).isError).toBe(true);
    expect(seen).toHaveLength(count);
  });

  it('reads exported text in successive pieces and gets ordinary files as media', async () => {
    const whole = 'a'.repeat(12000) + 'the last part';
    const api = client(u => {
      if (u.pathname.endsWith('/export')) {
        expect(u.searchParams.get('mimeType')).toBe('text/plain');
        return new Response(whole);
      }
      if (u.searchParams.get('alt') === 'media') return new Response('plain text');
      const mimeType = u.pathname.endsWith('/doc') ? 'application/vnd.google-apps.document' : 'text/plain';
      return Response.json({ name: 'Notes', id: 'id', mimeType });
    });
    const tools = driveTools(api('drive'), api('sheets'), async () => undefined);
    const first = JSON.parse((await run(tools, 'drive_read', { id: 'doc' })).content);
    expect(first.nextOffset).toBe(12000);
    expect(JSON.parse((await run(tools, 'drive_read', { id: 'doc', offset: first.nextOffset })).content).text).toBe(
      'the last part',
    );
    expect(JSON.parse((await run(tools, 'drive_read', { id: 'txt' })).content).text).toBe('plain text');
  });

  it('warms up People search and keeps separate people with the same name', async () => {
    const queries: string[] = [];
    const api = client(u => {
      expect(u.hostname + u.pathname).toBe('people.googleapis.com/v1/people:searchContacts');
      queries.push(u.searchParams.get('query')!);
      return Response.json({
        results: ['amy@a.example', 'amy@b.example'].map(value => ({
          person: { names: [{ displayName: 'Amy' }], emailAddresses: [{ value }] },
        })),
      });
    });
    const result = await run(contactTools(api('contacts')), 'contacts_search', { query: 'Amy' });
    expect(queries).toEqual(['', 'Amy']);
    expect(result.external).toBe(true);
    expect(JSON.parse(result.content).map((p: { emails: string[] }) => p.emails)).toEqual([
      ['amy@a.example'],
      ['amy@b.example'],
    ]);
  });

  it('lists Google task lists and pages, writes dates, and can complete and reopen tasks', async () => {
    const bodies: unknown[] = [];
    const api = client((u, init) => {
      expect(u.hostname).toBe('tasks.googleapis.com');
      if (u.pathname.endsWith('/users/@me/lists')) return Response.json({ items: [{ id: 'l1', title: 'Personal' }] });
      if (init?.body) {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ id: 't1' });
      }
      expect(u.pathname).toBe('/tasks/v1/lists/l1/tasks');
      expect(u.searchParams.get('showHidden')).toBe('true');
      expect(u.searchParams.get('pageToken')).toBe('next');
      return Response.json({ items: [{ id: 't1', title: 'Done item' }] });
    });
    const tools = taskTools(api('tasks'));
    expect((await run(tools, 'tasks_lists', {})).content).toContain('Personal');
    expect((await run(tools, 'tasks_list', { list: 'l1', completed: true, pageToken: 'next' })).content).toContain(
      'Done item',
    );
    expect((await run(tools, 'tasks_create', { title: 'Buy groceries', date: '2026-02-30' })).isError).toBe(true);
    await run(tools, 'tasks_create', { title: 'Buy groceries', date: '2026-12-01' });
    for (const completed of [true, false]) await run(tools, 'tasks_set_status', { list: 'l1', id: 't1', completed });
    expect(bodies).toEqual([
      { title: 'Buy groceries', due: '2026-12-01T00:00:00Z' },
      { status: 'completed' },
      { status: 'needsAction' },
    ]);
  });

  it('creates all-day personal events with exclusive end dates and never adds guests through that tool', async () => {
    const sent: unknown[] = [];
    const api = client((u, init) => {
      expect(u.searchParams.has('sendUpdates')).toBe(false);
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: 'one' });
    });
    const tools = calendarTools(api('calendar'));
    const args = { title: 'Vacation', start: '2026-12-01', end: '2026-12-02' };
    expect((await run(tools, 'calendar_create', { ...args, guests: ['a@example.com'] })).isError).toBe(true);
    expect((await run(tools, 'calendar_create', { ...args, end: '2026-12-01' })).isError).toBe(true);
    await run(tools, 'calendar_create', args);
    expect(sent).toEqual([
      expect.objectContaining({ start: { date: '2026-12-01' }, end: { date: '2026-12-02' }, visibility: 'private' }),
    ]);
  });

  it('finds conflicts across calendar pages and skips adjacent, declined, free, cancelled and all-day events', async () => {
    const event = (id: string, minute: number, end: number) => ({
      id,
      summary: id,
      start: { dateTime: new Date(+now + minute * 60000).toISOString() },
      end: { dateTime: new Date(+now + end * 60000).toISOString() },
    });
    const api = client(u =>
      u.searchParams.has('pageToken')
        ? Response.json({ items: [event('conflict', 9, 25), event('adjacent', 25, 45)] })
        : Response.json({
            nextPageToken: 'p2',
            items: [
              { id: 'day', start: { date: '2026-11-29' }, end: { date: '2026-11-30' } },
              { ...event('cancelled', 3, 15), status: 'cancelled' },
              { ...event('free', 4, 16), transparency: 'transparent' },
              { ...event('declined', 5, 17), attendees: [{ self: true, responseStatus: 'declined' }] },
              event('meeting', 8, 10),
            ],
          }),
    );
    const notices = await calendarNotices(api('calendar'), now);
    expect(notices.map(n => n.key[0]).toSorted()).toEqual(['overlap', 'soon', 'soon']);
    expect(notices.find(n => n.key[0] === 'overlap')?.text).toContain('conflict');
    expect(notices.map(n => n.text).join('')).not.toMatch(/free|declined|cancelled|adjacent/);
  });
});
