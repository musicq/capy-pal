import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { fail, ok, type Tool } from '../agent/tools.ts';
import type { Gateway } from '../gateway/gateway.ts';
import { PhoneError, type PhoneStore } from '../store/iphone.ts';
import type { WebHandler } from '../web.ts';
import { isObject } from './iphone-data.ts';
import { settings, sources } from './shortcut-data.ts';
import { outside, spec } from './tool-spec.ts';

const keyPattern = /^[0-9a-f]{64}$/;
const categories = { calendar: 'Apple Calendar', reminders: 'Apple Reminders', health: 'Apple Health' };
const landing = readFileSync(new URL('./iphone-pair.html', import.meta.url), 'utf8');
const shortcutFile = readFileSync(new URL('./Capy-Sync.shortcut', import.meta.url));
const notificationFile = readFileSync(new URL('./Capy-Notifications.shortcut', import.meta.url));
const guideCss = readFileSync(new URL('./guide.css', import.meta.url), 'utf8');
const pairJs = readFileSync(new URL('./iphone-pair.js', import.meta.url), 'utf8');
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_500_000) throw new PhoneError(413, 'The sync is too large.');
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (isObject(value)) return value;
  } catch {
    /* invalid JSON */
  }
  throw new PhoneError(400, 'The request is malformed.');
}
export function createPhoneConnector(
  store: PhoneStore,
  publicUrl: string,
  resume: Gateway['resume'],
  /** one line per request from a phone: which door, how it ended and why. Never what the phone sent. */
  log: (line: string, detail?: unknown) => void = () => {},
) {
  const base = publicUrl.replace(/\/+$/, '');
  const http: WebHandler = async (req, url, res) => {
    if (!url.pathname.startsWith('/iphone/')) return false;
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    if (
      req.method === 'GET' &&
      ['/iphone/Capy-Sync.shortcut', '/iphone/Capy-Notifications.shortcut'].includes(url.pathname)
    ) {
      res
        .writeHead(200, {
          'content-type': 'application/x-apple-shortcut',
          'content-disposition': 'attachment; filename="Capy-Sync.shortcut"',
        })
        .end(url.pathname.endsWith('Capy-Notifications.shortcut') ? notificationFile : shortcutFile);
      return true;
    }
    if (req.method === 'GET' && ['/iphone/pair.js', '/iphone/guide.css'].includes(url.pathname)) {
      const js = url.pathname.endsWith('.js');
      res
        .writeHead(200, { 'content-type': js ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8' })
        .end(js ? pairJs : guideCss);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/iphone/pair') {
      res.setHeader(
        'content-security-policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(landing);
      return true;
    }
    const endpoint = url.pathname.slice('/iphone/'.length);
    const reply = (status: number, value: unknown) => {
      // without this a phone that never gets through is indistinguishable from one that never tried
      log('iphone request', {
        endpoint,
        status,
        ...(isObject(value) && typeof value.error === 'string' && { error: value.error }),
        ...(isObject(value) && typeof value.message === 'string' && { result: value.message }),
      });
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
    };
    try {
      if (req.method !== 'POST') throw new PhoneError(405, 'POST required.');
      if (req.headers['content-type']?.split(';')[0] !== 'application/json')
        throw new PhoneError(415, 'JSON required.');
      if (endpoint === 'shortcut-pair') {
        const input = await body(req);
        const { code } = input;
        if (typeof code !== 'string' || !keyPattern.test(code))
          throw new PhoneError(400, 'The pairing code is malformed.');
        let prefs;
        try {
          prefs = settings(input.settings);
        } catch {
          throw new PhoneError(400, 'Choose what to share.');
        }
        reply(200, await store.pair(code, new Date(), prefs));
        return true;
      }
      if (endpoint === 'pair-status') {
        const receipt = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
        if (!receipt) throw new PhoneError(401, 'This pairing’s receipt is required.');
        reply(200, await store.receipt(receipt));
        return true;
      }
      if (endpoint !== 'shortcut-sync') throw new PhoneError(404, 'No such endpoint.');
      const token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw new PhoneError(401, 'An upload credential is required.');
      const result = await store.uploadShortcut(token, await body(req), new Date());
      if (result.userId) resume(result.userId);
      reply(200, {
        message: result.ignored
          ? 'Skipped this notification.'
          : result.accepted
            ? 'Synced'
            : 'Already have this batch or newer data',
        // tells the shortcut this was no notification, so a run by hand carries on with the sync
        ...('empty' in result && result.empty && { empty: true }),
      });
    } catch (e) {
      if (!(e instanceof PhoneError)) throw e;
      reply(e.status, { error: e.message });
    }
    return true;
  };

  async function tools(userId: string): Promise<Tool[]> {
    const connected = await store.forUser(userId);
    const list: Tool[] = [
      {
        spec: spec(
          'iphone_connect',
          `Pair this user's own iPhone with the assistant. Each can be turned on separately: Apple Calendar, Reminders, Health (steps, sleep) and new notifications from chosen apps (iOS 27 and later; important ones prompt a timely alert, ordinary ones a combined digest). Include these options when the user asks what can be connected. ${connected ? 'A phone is already paired; a new phone that pairs successfully replaces the old device and its summaries.' : 'Give a link when the user wants to connect.'}`,
          {},
          [],
          'grant',
        ),
        async run(ctx) {
          if (ctx.userId !== userId) return fail('User mismatch.');
          if (!base.startsWith('https://'))
            return fail('Phone pairing needs an HTTPS PUBLIC_URL the iPhone can reach.');
          const code = await store.pairing(userId, ctx.now);
          return ok(
            `Open this link on your own iPhone, choose what to share and add a separate Apple Shortcut. Scheduled syncs and a heads-up when the data changes can be set up. The link is valid for ten minutes and is for this user alone: ${base}/iphone/pair#${code}`,
          );
        },
      },
    ];
    if (!connected) return list;
    const { deviceId, snapshot, shortcut } = connected;
    list.push({
      spec: {
        ...spec(
          'iphone_disconnect',
          'Revoke the user’s own iPhone upload credential and clear the phone summaries on the server.',
          {},
          [],
          'delete',
        ),
        account: deviceId,
      },
      run: async ctx =>
        (await store.disconnect(ctx.userId, deviceId))
          ? ok('Unpaired; the phone summaries are cleared.')
          : fail('The connection has changed.'),
    });
    if (!shortcut) return list;
    list.push({
      spec: spec(
        'iphone_status',
        'Check what the user’s phone shares, whether changes prompt you to take a look, and when it last synced.',
        {},
        [],
      ),
      async run(ctx) {
        const fresh = await store.forUser(ctx.userId);
        if (fresh?.deviceId !== deviceId || !fresh.shortcut) return fail('The phone connection has changed.');
        const labels = {
          calendar: categories.calendar,
          reminders: categories.reminders,
          steps: 'daily steps',
          sleep: 'sleep time',
        };
        const sharing = [
          ...sources.filter(key => fresh.shortcut![key]).map(key => labels[key]),
          ...(fresh.shortcut.notifications ? ['notifications from chosen apps'] : []),
        ].join(', ');
        return ok(
          `Paired through the Shortcut. Phone data captured at: ${fresh.snapshot?.capturedAt ?? fresh.receivedAt?.toISOString() ?? 'not synced yet'}. ${fresh.shortcut.notifications ? 'Last notification received: ' + (fresh.notificationAt?.toISOString() ?? 'waiting for the first') + '. ' : ''}Shared: ${sharing}. Taking a look on changes is ${fresh.shortcut.notify ? 'on' : 'off'}.`,
        );
      },
    });
    for (const key of ['calendar', 'reminders', 'health'] as const) {
      if (!snapshot?.[key]) continue;
      list.push({
        spec: spec(
          'iphone_' + key,
          `Read the ${categories[key]} data from this user's phone as of its last sync. Calendar covers 14 days from today, reminders only unfinished ones; health is by the phone's local date, with steps and sleep per calendar day. A missing value means there was no readable data. Tell the user how recent the data is.`,
          { offset: { type: 'integer', minimum: 0, description: 'Item to start from, default 0' } },
          [],
        ),
        async run(ctx, args) {
          const fresh = await store.forUser(ctx.userId),
            data = fresh?.snapshot?.[key];
          if (fresh?.deviceId !== deviceId || !fresh.snapshot || !data)
            return fail('This phone sharing is off or the connection has changed.');
          const offset = args.offset ?? 0;
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
            return fail('offset must be a non-negative integer.');
          const items = 'days' in data ? data.days : data.items;
          return outside({
            asOf: fresh.snapshot.capturedAt,
            timezone: fresh.snapshot.timezone,
            ...(key === 'calendar' && { from: fresh.snapshot.from, until: fresh.snapshot.until }),
            ...('days' in data
              ? { sharesSteps: data.sharesSteps, sharesSleep: data.sharesSleep }
              : { truncated: data.truncated }),
            nextOffset: offset + 8 < items.length ? offset + 8 : undefined,
            items: items.slice(offset, offset + 8),
          });
        },
      });
    }
    return list;
  }
  return { http, tools };
}
