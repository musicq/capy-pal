import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Computer } from '../src/computer.ts';
import { sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { migratePhoneNotices } from '../src/store/migrate-phone-notices.ts';
import { createPhoneConnector } from '../src/connect/iphone.ts';
import { createPhoneStore } from '../src/store/iphone.ts';
import { startWeb } from '../src/web.ts';
import { answer, calls, fauxToolCall, startApp, type App } from './helpers.ts';

function noticeComputer() {
  const files = new Map<string, Uint8Array>();
  const computer: Computer = {
    health: async () => undefined,
    exec: async () => {
      throw new Error('unexpected shell call');
    },
    put: async (path, bytes) => {
      files.set(path, bytes);
    },
    get: async path => {
      const bytes = files.get(path);
      if (!bytes) throw new Error('No such file: ' + path);
      return bytes;
    },
  };
  return { computer, files, contents: () => [...files.values()].map(b => JSON.parse(Buffer.from(b).toString())) };
}

describe('each user’s own iPhone', () => {
  let app: App;
  let phones: ReturnType<typeof createPhoneStore>;
  let connector: ReturnType<typeof createPhoneConnector>;
  let url: string;
  let stop: AbortController;
  let seats: ReturnType<typeof noticeComputer>[];
  let advance: number;
  beforeEach(async () => {
    advance = 0;
    seats = [noticeComputer(), noticeComputer()];
    const computers = seats.map(s => s.computer);
    app = await startApp({
      computers,
      now: () => new Date(Date.now() + advance),
      toolsFor: user => connector.tools(user.id),
    });
    phones = createPhoneStore(app.db, computers, { noticeBatchMs: 0 });
    connector = createPhoneConnector(phones, 'https://phone.example', app.gateway.resume);
    stop = new AbortController();
    const port = await startWeb({ port: 0, handlers: [connector.http] }, stop.signal);
    url = 'http://127.0.0.1:' + port + '/iphone/';
  });
  afterEach(async () => {
    stop.abort();
    await app.stop();
  });
  function post(path: string, data: unknown = {}, token?: string) {
    return fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
      body: JSON.stringify(data),
    });
  }
  const prefs = { calendar: true, reminders: false, steps: true, sleep: true, notify: false };
  async function pair(address: string) {
    const user = await app.store.signUp('fake', address);
    const code = await phones.pairing(user.id, new Date());
    const { token, deviceId } = await phones.pair(code, new Date(), prefs);
    return { user, token, deviceId, code };
  }
  it('expires and consumes a pairing code exactly once', async () => {
    const a = await pair('alice');
    expect((await post('shortcut-pair', { code: a.code, settings: prefs })).status).toBe(410);
    const expired = await phones.pairing(a.user.id, new Date(Date.now() - 601_000));
    expect((await post('shortcut-pair', { code: expired, settings: prefs })).status).toBe(410);
    const code = await phones.pairing(a.user.id, new Date());
    const results = await Promise.all([
      post('shortcut-pair', { code, settings: prefs }),
      post('shortcut-pair', { code, settings: prefs }),
    ]);
    expect(results.map(r => r.status).toSorted()).toEqual([200, 410]);
    expect((await post('shortcut-sync', {}, a.token)).status).toBe(401);
  });
  it('installs a credential-free shortcut and scopes uploads and proactive notifications to the paired user', async () => {
    const other = await pair('other');
    const user = await app.store.signUp('fake', 'shortcut');
    const code = await phones.pairing(user.id, new Date());
    const settings = { calendar: true, reminders: false, steps: true, sleep: true, notify: true };
    expect((await post('shortcut-pair', { code, settings: {} })).status).toBe(400);
    const response = await post('shortcut-pair', { code, settings });
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    const download = await fetch(url + 'Capy-Sync.shortcut');
    expect(download.headers.get('content-type')).toBe('application/x-apple-shortcut');
    expect(
      Buffer.from(await download.arrayBuffer())
        .subarray(0, 4)
        .toString(),
    ).toBe('AEA1');
    const helppage = await (await fetch(url + 'pair')).text();
    expect(helppage).toContain('Run Immediately');
    expect(helppage).not.toContain(token);
    for (const endpoint of ['pair', 'sync', 'status', 'next', 'receipt', 'disconnect'])
      expect((await post(endpoint, {}, token)).status).toBe(404);
    const first = Date.now() - 60000;
    const timestamp = (ms: number) => new Date(first + ms).toISOString();
    const day = timestamp(0).slice(0, 10);
    const event = { title: 'Dinner', calendar: 'Family', start: timestamp(20000), end: timestamp(40000), allDay: '0' };
    const data = {
      timezone: 'UTC',
      capturedAt: timestamp(0),
      from: timestamp(0),
      until: timestamp(86400000),
      calendar: JSON.stringify(event),
      steps: JSON.stringify({ day, value: '1234' }),
      sleep: '',
      reminders: '',
      userId: other.user.id,
    };
    expect((await post('shortcut-sync', data)).status).toBe(401);
    app.model.script([answer('Your phone data has synced.')]);
    const result = await Promise.all([post('shortcut-sync', data, token), post('shortcut-sync', data, token)]);
    expect(result.map(r => r.status)).toEqual([200, 200]);
    await app.gateway.idle();
    const inbox = () => app.db.query.inbox.findMany();
    expect((await inbox()).filter(r => r.kind === 'wakeup')).toMatchObject([{ userId: user.id, tainted: true }]);
    expect((await phones.forUser(other.user.id))?.snapshot).toBeNull();
    expect((await phones.forUser(user.id))?.snapshot?.health?.days).toEqual([{ day, steps: 1234 }]);
    expect((await connector.tools(user.id)).map(t => t.spec.name)).toContain('iphone_calendar');
    expect((await connector.tools(user.id)).map(t => t.spec.name)).not.toContain('iphone_calendar_create');
    const reader = (await connector.tools(user.id)).find(t => t.spec.name === 'iphone_calendar')!;
    const ctx = { userId: user.id, turnId: 't', key: 'read', background: false, now: new Date() };
    expect((await reader.run(ctx, {})).content).toContain('Dinner');
    expect((await reader.run({ ...ctx, userId: other.user.id }, {})).isError).toBe(true);
    expect((await post('shortcut-sync', { ...data, capturedAt: timestamp(1000) }, token)).status).toBe(200);
    expect((await inbox()).filter(r => r.kind === 'wakeup')).toHaveLength(1);
    expect((await post('shortcut-sync', { ...data, reminders: '{}', capturedAt: timestamp(2000) }, token)).status).toBe(
      400,
    );
    app.model.script([answer('Your calendar changed.')]);
    expect((await post('shortcut-sync', { ...data, calendar: '', capturedAt: timestamp(2000) }, token)).status).toBe(
      200,
    );
    await app.gateway.idle();
    expect((await inbox()).filter(r => r.kind === 'wakeup')).toHaveLength(2);
    expect((await post('shortcut-sync', data, token)).status).toBe(200);
    expect((await phones.forUser(user.id))?.snapshot?.calendar?.items).toEqual([]);
    const replacement = await phones.pair(await phones.pairing(user.id, new Date()), new Date(), {
      ...settings,
      notify: false,
    });
    expect((await post('shortcut-sync', data, token)).status).toBe(401);
    expect((await post('shortcut-sync', data, replacement.token)).status).toBe(200);
    expect((await inbox()).filter(r => r.kind === 'wakeup')).toHaveLength(2);
  });
  it('relays only to the paired computer and lets Capy alert, defer and ignore without persisting the input', async () => {
    const legacy = await pair('old');
    const owner = await app.store.signUp('fake', 'owner', {}, 2);
    const other = await app.store.signUp('fake', 'other-owner', {}, 2);
    const now = new Date();
    const options = { ...prefs, notifications: true };
    const { token, receipt, deviceId } = await phones.pair(await phones.pairing(owner.id, now), now, options);
    const otherPair = await phones.pair(await phones.pairing(other.id, now), now, options);
    const data = {
      kind: 'notification',
      date: now.toISOString(),
      title: 'private-title-481',
      body: 'private-body-481',
      app: 'private.app',
      userId: other.id,
    };
    expect((await post('shortcut-sync', data, receipt)).status).toBe(401);
    expect((await post('shortcut-sync', data, legacy.token)).status).toBe(403);
    expect((await post('pair-status', {}, token)).status).toBe(410);
    expect((await phones.receipt(receipt)).notificationAt).toBeNull();
    app.model.script([answer('Your gate changed, check your flight.')]);
    await Promise.all([post('shortcut-sync', data, token), post('shortcut-sync', data, token)]);
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Your gate changed, check your flight.']);
    expect(app.chat.out.filter(x => x.out.kind === 'text').map(x => x.address)).toEqual(['owner']);
    expect((await phones.receipt(receipt)).notificationAt).toBeInstanceOf(Date);
    expect(seats[0]!.contents()).toMatchObject([{ title: data.title, body: data.body }]);
    expect([...seats[0]!.files.keys()][0]).toMatch(/^app-notifications\/[0-9a-f]{64}\.json$/);
    expect(seats[1]!.files.size).toBe(0);
    const request = JSON.stringify(app.model.requests[0]);
    expect(request).toContain(data.body);
    expect(request).not.toContain('"name":"shell"');
    expect(app.model.requests).toHaveLength(1);
    await post('shortcut-sync', { ...data, title: '验证码', body: '123456' }, token);
    await post('shortcut-sync', { ...data, body: app.chat.texts()[0] }, token);
    expect(seats[0]!.files.size).toBe(1);
    app.model.script([
      calls(fauxToolCall('defer_app_notifications', { numbers: [1], minutes: 12 })),
      calls(fauxToolCall('pass', {})),
    ]);
    await post('shortcut-sync', { ...data, body: 'private-later-98' }, token);
    await app.gateway.idle();
    expect(app.chat.texts()).toHaveLength(1);
    let rows = await app.db.query.inbox.findMany();
    expect(rows.filter(i => i.kind === 'app_digest')).toHaveLength(1);
    expect(rows.every(i => /^[0-9a-f]{64}$/.test(i.text))).toBe(true);
    advance = 13 * 60000;
    app.model.script([answer('A section you follow has been updated.')]);
    await app.scheduler.tick();
    await app.gateway.idle();
    expect(app.chat.texts()).toHaveLength(2);
    expect(JSON.stringify(app.model.requests.at(-1))).toContain('private-later-98');
    app.model.script([calls(fauxToolCall('pass', {}))]);
    await post('shortcut-sync', { ...data, body: 'private-skip-41' }, otherPair.token);
    await app.gateway.idle();
    expect(app.chat.texts()).toHaveLength(2);
    expect(seats[1]!.contents()).toMatchObject([{ body: 'private-skip-41' }]);
    expect(JSON.stringify(app.model.requests.at(-1))).not.toContain('private-body-481');
    rows = await app.db.query.inbox.findMany();
    const persisted = JSON.stringify([
      rows,
      await app.db.query.toolCalls.findMany(),
      await app.db.query.messages.findMany(),
      await app.db.query.turns.findMany(),
      app.logs,
    ]);
    for (const privateText of [data.title, data.body, data.app, 'private-later-98', 'private-skip-41'])
      expect(persisted).not.toContain(privateText);
    expect(await phones.disconnect(owner.id, deviceId)).toBe(true);
    expect((await post('shortcut-sync', data, token)).status).toBe(401);
  });
  it('holds ordinary notifications for the next batch mark and looks at a time-sensitive one right away', async () => {
    const batched = createPhoneStore(
      app.db,
      seats.map(s => s.computer),
    );
    const user = await app.store.signUp('fake', 'batched', {}, 2);
    const now = new Date('2026-11-29T08:03:20Z');
    const { token } = await batched.pair(await batched.pairing(user.id, now), now, { ...prefs, notifications: true });
    const upload = (fields: Record<string, unknown>) =>
      batched.uploadShortcut(token, { kind: 'notification', app: 'shop', ...fields }, now);

    // two ordinary ones: stored, nobody woken, both due at the same mark
    expect(await upload({ title: 'Your parcel has shipped' })).toEqual({ accepted: true, userId: undefined });
    expect(await upload({ title: 'New weekend events' })).toEqual({ accepted: true, userId: undefined });
    // one that can't wait wakes the agent now
    expect(await upload({ title: 'Gate change', timeSensitive: true })).toEqual({ accepted: true, userId: user.id });
    const waiting = await app.db.query.inbox.findMany({ where: (i, { eq }) => eq(i.userId, user.id) });
    expect(waiting.map(i => i.at.toISOString()).toSorted()).toEqual([
      '2026-11-29T08:03:20.000Z',
      '2026-11-29T08:10:00.000Z',
      '2026-11-29T08:10:00.000Z',
    ]);
    // nothing is due for the two until the mark, then they come together
    expect(await app.store.takeAppNotices(user.id, 't-early', new Date('2026-11-29T08:09:59Z'))).toHaveLength(1);
    expect(await app.store.takeAppNotices(user.id, 't-mark', new Date('2026-11-29T08:10:00Z'))).toHaveLength(2);
  });

  it('accepts partial and localized Shortcuts notifications without changing the phone configuration', async () => {
    const user = await app.store.signUp('fake', 'partial-notices', {}, 2);
    const now = new Date();
    const { token, receipt } = await phones.pair(await phones.pairing(user.id, now), now, {
      ...prefs,
      notifications: true,
    });
    const upload = (fields: Record<string, unknown>) =>
      post('shortcut-sync', { kind: 'notification', ...fields }, token);
    // A lock-screen preview can be empty. A synchronization error can trigger the automation itself.
    for (const fields of [
      { app: 'test', title: null, body: [] },
      { app: 'com.apple.shortcuts', date: { unexpected: true } },
      { title: 'Capy 同步失败', date: '1970-01-01T00:00:00Z' },
      { title: 'Capy-Sync', body: 'Capy 同步失败\nThe notification is malformed or the phone time is wrong.' },
    ]) {
      expect((await upload(fields)).status).toBe(200);
    }
    expect(await phones.receipt(receipt)).toEqual({ receivedAt: null, notificationAt: null });
    expect(seats[0]!.contents()).toHaveLength(0);
    // a run by hand reaches the server as a notification with nothing in it: the answer says so, and the shortcut
    // carries on with its full sync instead of stopping there
    expect(await (await upload({ app: '', title: '', body: '' })).json()).toMatchObject({ empty: true });
    expect(await (await upload({ app: 'com.apple.shortcuts' })).json()).not.toHaveProperty('empty');
    app.model.script([calls(fauxToolCall('pass', {})), calls(fauxToolCall('pass', {}))]);
    const sample = { body: 'Arriving later', date: '29/11/2026, 1:55 PM', timeSensitive: 1 };
    expect((await upload(sample)).status).toBe(200);
    expect((await upload({ ...sample, app: null, title: [] })).status).toBe(200);
    expect(
      (
        await upload({
          app: { BundleIdentifier: 'com.example.calendar' },
          title: 'Meeting tomorrow',
          date: Math.floor(+now / 1000),
        })
      ).status,
    ).toBe(200);
    const all = seats[0]!.contents();
    expect(all).toHaveLength(2);
    expect(all).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: '', body: 'Arriving later', timeSensitive: true }),
        expect.objectContaining({ app: 'com.example.calendar', title: 'Meeting tomorrow', body: '' }),
      ]),
    );
    expect((await phones.receipt(receipt)).notificationAt).toBeInstanceOf(Date);
    const bad = await upload({ title: 'sample', body: { text: 'private' } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "The notification's body is not text." });
    const future = await upload({ title: 'sample', date: new Date(+now + 86400_000).toISOString() });
    expect(future.status).toBe(400);
    expect(await future.json()).toEqual({ error: expect.stringContaining('ahead of the server') });
  });
  it('deduplicates undated notifications across a clock boundary and allows a later identical notification', async () => {
    const user = await app.store.signUp('fake', 'no-notice-date', {}, 2);
    const now = new Date('2026-11-29T05:59:59.000Z');
    const { token } = await phones.pair(await phones.pairing(user.id, now), now, { ...prefs, notifications: true });
    const sample = { kind: 'notification', app: 'sample', title: 'Delivery update' };
    await phones.uploadShortcut(token, sample, now);
    await phones.uploadShortcut(token, sample, new Date(+now + 2000));
    expect(seats[0]!.contents()).toHaveLength(1);
    await phones.uploadShortcut(token, sample, new Date(+now + 300_001));
    expect(seats[0]!.contents()).toHaveLength(2);
  });
  it('rolls back a failed relay and its receipt and retries an unavailable file read without leaking it', async () => {
    const user = await app.store.signUp('fake', 'offline', {}, 2);
    const now = new Date();
    const { token, receipt } = await phones.pair(await phones.pairing(user.id, now), now, {
      ...prefs,
      notifications: true,
    });
    const computer = seats[0]!.computer;
    const { put, get } = computer;
    computer.put = async () => {
      throw Error('private-provider-text');
    };
    const notice = { kind: 'notification', body: 'private-body', date: now.toISOString() };
    const failed = await post('shortcut-sync', notice, token);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('private-provider-text');
    expect(await phones.receipt(receipt)).toMatchObject({ notificationAt: null });
    expect(await app.db.query.inbox.findMany()).toHaveLength(0);
    computer.put = put;
    computer.get = async () => {
      throw Error('private-provider-text');
    };
    expect((await post('shortcut-sync', notice, token)).status).toBe(200);
    await app.gateway.idle();
    expect(app.model.requests).toHaveLength(0);
    expect(await app.db.query.inbox.findFirst()).toMatchObject({ turnId: null, doneAt: null });
    advance = 6 * 60000;
    computer.get = get;
    app.model.script([calls(fauxToolCall('pass', {}))]);
    await app.scheduler.tick();
    await app.gateway.idle();
    expect(app.model.requests).toHaveLength(1);
    expect(app.chat.texts()).toEqual([]);
    expect(app.logs.join(' ')).not.toContain('private-provider-text');
  });
  it('cancels a scheduled digest when pairing is replaced, without removing another owner’s delivery', async () => {
    const now = new Date();
    for (const address of ['first', 'second']) {
      const user = await app.store.signUp('fake', address, {}, 2);
      const prefsWithNotices = { ...prefs, notifications: true };
      const { token } = await phones.pair(await phones.pairing(user.id, now), now, prefsWithNotices);
      app.model.script([
        calls(fauxToolCall('defer_app_notifications', { numbers: [1], minutes: 10 })),
        calls(fauxToolCall('pass', {})),
      ]);
      await post('shortcut-sync', { kind: 'notification', body: address + ' private update' }, token);
      await app.gateway.idle();
      if (address === 'first') {
        await phones.pair(await phones.pairing(user.id, now), now, prefsWithNotices);
        expect((await post('shortcut-sync', { kind: 'notification', body: 'after revoke' }, token)).status).toBe(401);
      }
    }
    advance = 11 * 60_000;
    app.model.script([answer('Your weekly report is updated.')]);
    await app.scheduler.tick();
    await app.gateway.idle();
    expect(app.chat.out.filter(o => o.out.kind === 'text').map(o => o.address)).toEqual(['second']);
    expect(app.chat.out.filter(o => o.out.kind === 'typing')).toEqual([]);
    expect(JSON.stringify(app.model.requests.at(-1))).not.toContain('first private update');
  });
  it('moves pending legacy data before dropping the plaintext queue and old wake payloads', async () => {
    const owner = await app.store.signUp('fake', 'migration', {}, 2);
    const now = new Date();
    const { deviceId } = await phones.pair(await phones.pairing(owner.id, now), now, { ...prefs, notifications: true });
    const key = 'a'.repeat(64);
    await app.db.execute(sql`drop index inbox_app_notices_due`);
    const migration = readFileSync(
      new URL('../drizzle/0009_private_app_notifications.sql', import.meta.url),
      'utf8',
    ).split('--> statement-breakpoint');
    await app.db.execute(
      sql`create table phone_notices (id text,device_id text,received_at timestamptz,stage text,app text,title text,body text,time_sensitive boolean)`,
    );
    await app.db.execute(
      sql`insert into phone_notices values (${key},${deviceId},now(),'digest','app','legacy-title','legacy-body',false)`,
    );
    await app.db.execute(
      sql`insert into inbox (id,user_id,kind,text) values ('inb_phone_notice_old',${owner.id},'wakeup',${'Instructions\n' + JSON.stringify([{ app: 'app', title: 'old-wake', body: 'wake-body' }])})`,
    );
    await expect(app.db.execute(sql.raw(migration[0]!))).rejects.toThrow();
    await expect(migratePhoneNotices(app.db, [])).rejects.toThrow('assigned computer');
    await migratePhoneNotices(
      app.db,
      seats.map(s => s.computer),
    );
    await migratePhoneNotices(
      app.db,
      seats.map(s => s.computer),
    );
    for (const statement of migration) await app.db.execute(sql.raw(statement));
    expect(
      seats[0]!
        .contents()
        .map(n => n.body)
        .toSorted(),
    ).toEqual(['legacy-body', 'wake-body']);
    expect(seats[1]!.files.size).toBe(0);
    const items = await app.db.query.inbox.findMany();
    expect(items).toHaveLength(2);
    expect(items.every(i => i.kind === 'app_notice' && /^[0-9a-f]{64}$/.test(i.text))).toBe(true);
  });
  it('pairs from a normal chat and revokes a connection without sharing credentials in chat', async () => {
    const { chat, gateway, model } = app;
    model.script([calls(fauxToolCall('iphone_connect', {})), answer('Open the link on your phone.')]);
    await chat.write('Connect my iPhone');
    await gateway.idle();
    const [call] = await app.db.query.toolCalls.findMany();
    const link = /pair#([a-f0-9]{64})/.exec(JSON.stringify(call!.result))!;
    const { token, deviceId } = (await (await post('shortcut-pair', { code: link[1], settings: prefs })).json()) as {
      token: string;
      deviceId: string;
    };
    expect(JSON.stringify(call!.result)).not.toContain(token);
    const user = (await app.store.userAt('fake', 'u1'))!;
    const ctx = { userId: user.id, turnId: 't', key: 'revoke', background: false, now: new Date() };
    const tools = await connector.tools(user.id);
    const status = tools.find(t => t.spec.name === 'iphone_status')!;
    expect((await status.run(ctx, {})).content).toContain('not synced yet');
    const revoke = tools.find(t => t.spec.name === 'iphone_disconnect')!;
    expect(revoke.spec.account).toBe(deviceId);
    expect(revoke.spec.risk).toBe('delete');
    expect((await revoke.run(ctx, {})).isError).toBeFalsy();
    expect((await post('shortcut-sync', {}, token)).status).toBe(401);
    expect((await status.run(ctx, {})).isError).toBe(true);
  });
});
