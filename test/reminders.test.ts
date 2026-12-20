import { afterEach, describe, expect, it } from 'vitest';
import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { createComputer } from '../src/computer.ts';
import { createScheduler, exploreMinute } from '../src/gateway/scheduler.ts';
import { describeTime, parseTime } from '../src/lib/time.ts';
import { answer, calls, fauxToolCall, sent, startApp, toolResultsIn, type App } from './helpers.ts';

let app: App;
afterEach(async () => {
  await app?.stop();
  app = undefined as unknown as App;
});

describe('time', () => {
  it('reads a time with an offset exactly, and one without in the user’s zone', () => {
    expect(parseTime('2026-11-30T09:00:00+08:00')?.toISOString()).toBe('2026-11-30T01:00:00.000Z');
    expect(parseTime('2026-11-30T09:00', 'Asia/Shanghai')?.toISOString()).toBe('2026-11-30T01:00:00.000Z');
    expect(parseTime('2026-07-01 09:00', 'America/New_York')?.toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(parseTime('2026-11-30T09:00')).toBeUndefined();
    expect(parseTime('tomorrow morning')).toBeUndefined();
  });

  it('says the time the way a turn is told it', () => {
    expect(describeTime(new Date('2026-11-29T06:05:00Z'), 'Asia/Shanghai')).toBe('2026-11-29 Sun 14:05 (UTC+08:00)');
    expect(describeTime(new Date('2026-11-29T06:05:00Z'), 'America/New_York')).toBe('2026-11-29 Sun 01:05 (UTC-05:00)');
  });
});

describe('reminders', () => {
  // UTC+8 (Asia/Shanghai): local midnight plus so many minutes
  const at = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00+08:00`) + minute * 60_000);
  const offline = () => createComputer({ url: 'https://test.invalid', token: 'test' });
  const seeds = async (userId: string) =>
    (await app.db.query.wakeups.findMany({ where: (w, { eq }) => eq(w.userId, userId) })).filter(w =>
      w.id.startsWith('rem_day_'),
    );

  it('can quietly give itself another time while on its own', async () => {
    let now = at('2026-11-29', 1);
    app = await startApp({ computer: offline(), now: () => now });
    const user = await app.store.signUp('fake', 'u1', {}, 1);
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    await app.scheduler.tick(); // the day was empty: one wake-up is put on it
    now = at('2026-11-29', exploreMinute(user.id, '2026-11-29'));
    app.model.script([
      calls(
        fauxToolCall('reminder_set', {
          note: 'Check the standing desk’s loyalty price tomorrow',
          at: '2026-11-30T10:07:00+08:00',
          follow_up: true,
        }),
        fauxToolCall('share_page', { text: 'Prices are announced tomorrow.', url: 'https://shop.example/one' }),
      ),
    ]);
    expect(await app.scheduler.tick()).toBe(1);
    await app.gateway.idle();
    expect(await app.store.wakeups(user.id)).toMatchObject([
      { followUp: true, cron: null, note: 'Check the standing desk’s loyalty price tomorrow' },
    ]);
    expect(app.chat.out).toEqual([]);
    expect(app.model.requests).toHaveLength(1);
    expect(app.logs.some(line => line.includes('turn failed'))).toBe(false);
  });
  it('after a restart delivers an overdue reminder, and leaves alone a day whose moment has passed', async () => {
    const computer = offline();
    let now = at('2026-11-30', 0);
    app = await startApp({ computer, now: () => now });
    const user = await app.store.signUp('fake', 'u1', {}, 1);
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    // back up three quarters of an hour after the minute that day would have had
    now = at('2026-11-30', exploreMinute(user.id, '2026-11-30') + 45);
    await app.store.enqueue({ userId: user.id, kind: 'wakeup', text: 'Remind them to hand in the report' });
    app.model.script([answer('Time to hand in the report.')]);
    app.gateway.resume(user.id);
    await app.scheduler.tick();
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Time to hand in the report.']);
    expect(app.model.requests).toHaveLength(1);
    expect(await seeds(user.id)).toEqual([]);
  });
  it('picks a different minute for each day, inside the day and never a round one', () => {
    const days = Array.from({ length: 60 }, (_, d) => new Date(Date.UTC(2026, 10, 1 + d)).toISOString().slice(0, 10));
    const minutes = days.map(d => exploreMinute('usr_a', d));
    for (const m of minutes) {
      expect(m).toBeGreaterThanOrEqual(9 * 60);
      expect(m).toBeLessThan(21 * 60 + 5);
      expect(m % 5).not.toBe(0);
    }
    // no shift to learn: sixty days land on dozens of different times, and another user's days on other ones
    expect(new Set(minutes).size).toBeGreaterThan(40);
    expect(days.map(d => exploreMinute('usr_b', d))).not.toEqual(minutes);
    expect(exploreMinute('usr_a', days[0]!)).toBe(minutes[0]);
  });

  it('puts one wake-up on a day the agent left empty, at that day’s minute, and none on a day it planned itself', async () => {
    let now = at('2026-11-29', 1);
    const computer = createComputer({
      url: 'https://test.invalid',
      token: 'test',
      fetch: async () => Response.json({ output: 'no new discounts', exitCode: 0, timedOut: false, truncated: false }),
    });
    app = await startApp({ computer, now: () => now });
    const user = await app.store.signUp('fake', 'u1', {}, 1);
    const other = await app.store.signUp('fake', 'u2', {}, 1);
    await app.store.updateUser(other.id, { timezone: 'Asia/Shanghai' });
    await app.scheduler.tick();
    expect(await seeds(user.id)).toEqual([]); // no zone for the one with a computer
    expect(await seeds(other.id)).toEqual([]); // no computer for the one with a zone
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    now = at('2026-11-29', 2);
    const restart = createScheduler({ store: app.store, gateway: app.gateway, now: () => now });
    await Promise.all([app.scheduler.tick(), restart.tick()]);
    const due = exploreMinute(user.id, '2026-11-29');
    // one, however many schedulers looked; on the table for the agent to see, move or cancel
    expect(await seeds(user.id)).toMatchObject([{ followUp: true, status: 'active', nextAt: at('2026-11-29', due) }]);
    now = at('2026-11-29', due - 1);
    expect(await restart.tick()).toBe(0); // not yet
    now = at('2026-11-29', due);
    app.model.script([
      fauxAssistantMessage(
        [fauxText('Let me check.'), fauxToolCall('shell', { command: 'curl -s https://shop.example/deals' })],
        {
          stopReason: 'toolUse',
        },
      ),
      fauxAssistantMessage([fauxText('Nothing new.'), fauxToolCall('pass', {})], { stopReason: 'toolUse' }),
    ]);
    const counts = await Promise.all([app.scheduler.tick(), restart.tick()]);
    expect(counts[0]! + counts[1]!).toBe(1);
    await app.gateway.idle();
    // thinking aloud on its own time never reaches the user
    expect(app.chat.out).toEqual([]);
    expect(app.model.requests).toHaveLength(2);
    const woke = sent(app.model.requests[0]!);
    expect(woke).toContain("It's time for today's chance the system put in for you");
    expect(woke).toContain('Your own time: at most 3 chances a day. Today 1 used, 0 still set in the table.');
    now = at('2026-11-29', due + 20);
    await restart.tick();
    expect(await seeds(user.id)).toHaveLength(1); // the day has had its one

    // it planned tomorrow itself: the day is its own, nothing is added
    await app.store.addWakeup({
      userId: user.id,
      note: 'See whether the concert tickets are on sale',
      nextAt: at('2026-11-30', 863),
      followUp: true,
    });
    now = at('2026-11-30', 1);
    await restart.tick();
    expect(await seeds(user.id)).toHaveLength(1);

    // turned off: nothing on the next empty day either, and it can't set its own
    app.model.script([
      calls(fauxToolCall('profile_set', { explore: false })),
      answer("OK, I won't reach out on my own anymore."),
    ]);
    await app.chat.write('Stop reaching out to me on your own');
    await app.gateway.idle();
    expect((await app.store.user(user.id))?.explore).toBe(false);
    now = at('2026-12-02', 1);
    await restart.tick();
    expect(await seeds(user.id)).toHaveLength(1);
    app.model.script([
      calls(fauxToolCall('reminder_set', { note: 'Take a look', at: '2026-12-03T14:23:00+08:00', follow_up: true })),
      answer('OK.'),
    ]);
    await app.chat.write('Whatever');
    await app.gateway.idle();
    expect(toolResultsIn(app.model.requests.at(-1)!).join()).toContain('They turned off your own time');
  });

  it('lets the agent set its own times up to the day’s number, and say something with no page to hand over', async () => {
    let now = at('2026-11-29', 600);
    app = await startApp({ computer: offline(), now: () => now });
    app.model.script([answer('Here.')]);
    await app.chat.write('You there?');
    await app.gateway.idle();
    const user = (await app.store.userAt('fake', 'u1'))!;
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    const own = (hhmm: string) =>
      fauxToolCall('reminder_set', { note: `Take a look ${hhmm}`, at: `2026-11-29T${hhmm}:00+08:00`, follow_up: true });
    app.model.script([calls(own('13:37'), own('16:11'), own('19:43'), own('21:07')), answer('All set.')]);
    await app.chat.write('Plan today however you like');
    await app.gateway.idle();
    const results = toolResultsIn(app.model.requests.at(-1)!);
    expect(results.filter(r => r.startsWith('Set ('))).toHaveLength(3);
    expect(results.join()).toContain('You already have 3 chances of your own on 2026-11-29');
    // something they asked to be told about is theirs, not the agent's: it doesn't count
    app.model.script([
      calls(
        fauxToolCall('reminder_set', {
          note: 'Tell them if the flight drops below 2000',
          at: '2026-11-29T20:30:00+08:00',
        }),
      ),
      answer("I'm on it."),
    ]);
    await app.chat.write('Tell me if the flight drops below 2000');
    await app.gateway.idle();
    expect(toolResultsIn(app.model.requests.at(-1)!).join()).toContain('Set (');

    // its own time comes: what it writes outside a tool stays with it, what it tells arrives
    now = at('2026-11-29', 13 * 60 + 37);
    app.model.script([
      fauxAssistantMessage(
        [
          fauxText("It's raining, I'll let them know."),
          fauxToolCall('tell', { text: "It's pouring outside, take an umbrella." }),
        ],
        {
          stopReason: 'toolUse',
        },
      ),
    ]);
    expect(await app.scheduler.tick()).toBe(1);
    await app.gateway.idle();
    expect(app.chat.texts().at(-1)).toBe("It's pouring outside, take an umbrella.");
    expect(app.chat.texts()).not.toContain("It's raining, I'll let them know.");
    expect(sent(app.model.requests.at(-1)!)).toContain('Today 1 used, 2 still set in the table');
  });

  it('stops giving the agent its own time when the user has been silent for days, and catches them up when they are back', async () => {
    // 8:00, before any day's minute can fall: the days counted below don't depend on which minute a day gets
    let now = at('2026-11-20', 480);
    app = await startApp({ computer: offline(), now: () => now });
    const write = (text: string, id: string) =>
      app.chat.raw({ kind: 'text', channel: 'fake', address: 'u1', dedupe: id, at: +now, externalId: id, text });
    app.model.script([answer('Here.')]);
    await write('You there?', 'm1');
    await app.gateway.idle();
    const user = (await app.store.userAt('fake', 'u1'))!;
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    /** the start of that day, then its minute: how many wake-ups fired */
    const day = async (date: string) => {
      now = at(date, 1);
      await app.scheduler.tick();
      now = at(date, exploreMinute(user.id, date));
      return app.scheduler.tick();
    };

    // two days on they still hear from it
    app.model.script([calls(fauxToolCall('pass', {}))]);
    expect(await day('2026-11-22')).toBe(1);
    await app.gateway.idle();
    // four days without a word: no more knocking, and a time it set earlier is told why to keep to itself
    expect(await day('2026-11-24')).toBe(0);
    expect(await seeds(user.id)).toHaveLength(1);
    await app.store.enqueue({
      userId: user.id,
      kind: 'follow_up',
      text: 'Your follow-up: see whether the concert tickets are on sale yet',
    });
    app.model.script([calls(fauxToolCall('pass', {}))]);
    app.gateway.resume(user.id);
    await app.gateway.idle();
    expect(sent(app.model.requests.at(-1)!)).toContain("They haven't replied for 4 days");
    expect(app.chat.texts()).toEqual(['Here.']);

    // back: the turn they write in is told to catch them up, and the days start counting again
    now = at('2026-11-25', 700);
    app.model.script([answer('Welcome back. One thing from these days: concert tickets go on sale Friday.')]);
    await write("I'm back", 'm2');
    await app.gateway.idle();
    const back = sent(app.model.requests.at(-1)!);
    expect(back).toContain("They hadn't said anything for 5 days; this is their first message since");
    expect(back).not.toContain("haven't replied for");
    app.model.script([calls(fauxToolCall('pass', {}))]);
    expect(await day('2026-11-26')).toBe(1);
    await app.gateway.idle();
    const later = sent(app.model.requests.at(-1)!);
    expect(later).not.toContain("haven't replied for");
    expect(later).not.toContain("hadn't said anything for");
  });

  it('remembers why it chose to return and shares a separate public page with the same user', async () => {
    let now = new Date('2026-11-29T02:00:00Z');
    app = await startApp({ now: () => now });
    app.model.script([
      calls(
        fauxToolCall('reminder_set', {
          at: '2026-11-30T10:00:00+08:00',
          follow_up: true,
          note: 'Check the standing desk’s loyalty price; only say something if it dropped.',
        }),
      ),
      answer('The loyalty price isn’t out yet.'),
    ]);
    await app.chat.write('I have my eye on that standing desk; the loyalty price comes out tomorrow');
    await app.gateway.idle();
    const url = 'https://shop.example/sale';
    now = new Date('2026-11-30T02:00:00Z');
    app.model.script([
      fauxAssistantMessage(
        [
          fauxText('Let me share this.'),
          fauxToolCall('share_page', { text: 'Loyal customers get a discount on that desk too.', url }),
        ],
        {
          stopReason: 'toolUse',
        },
      ),
    ]);
    expect(await app.scheduler.tick()).toBe(1);
    expect(await app.scheduler.tick()).toBe(0);
    await app.gateway.idle();
    expect(sent(app.model.requests.at(-1)!)).toContain('This is a chance you set for yourself at');
    expect(sent(app.model.requests.at(-1)!)).toContain('Check the standing desk’s loyalty price');
    expect(app.chat.texts().slice(1)).toEqual(['Loyal customers get a discount on that desk too.', url]);
    expect(app.chat.out.at(-1)).toMatchObject({ address: 'u1', out: { kind: 'text', text: url, preview: true } });
  });
  it('wakes the agent once when the time comes, and it speaks in the thread', async () => {
    let now = new Date('2026-11-29T02:00:00Z');
    app = await startApp({ now: () => now });
    app.model.script([
      calls(
        fauxToolCall('reminder_set', { at: '2026-11-29T11:00:00+08:00', note: 'Remind the user to call their mom' }),
      ),
      answer("OK, I'll remind you at 11."),
    ]);
    await app.chat.write('Remind me to call my mom at 11');
    await app.gateway.idle();
    expect(toolResultsIn(app.model.requests[1]!).join('\n')).toContain('Set (');

    expect(await app.scheduler.tick()).toBe(0);
    now = new Date('2026-11-29T03:00:30Z');
    app.model.script([answer('Time to call your mom.')]);
    expect(await app.scheduler.tick()).toBe(1);
    expect(await app.scheduler.tick()).toBe(0);
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(["OK, I'll remind you at 11.", 'Time to call your mom.']);
    const woke = sent(app.model.requests.at(-1)!);
    expect(woke).toContain('Nobody is talking; this is what woke you');
    expect(woke).toContain('Remind the user to call their mom');
  });

  it('needs the user’s time zone before it can repeat, then comes round again', async () => {
    let now = new Date('2026-11-29T02:00:00Z');
    app = await startApp({ now: () => now });
    app.model.script([
      calls(fauxToolCall('reminder_set', { cron: '0 8 * * *', note: 'Each morning, go over today’s plans' })),
      calls(fauxToolCall('profile_set', { timezone: 'Asia/Shanghai' })),
      calls(fauxToolCall('reminder_set', { cron: '0 8 * * *', note: 'Each morning, go over today’s plans' })),
      answer('Every day at 8.'),
    ]);
    await app.chat.write('Tell me my plans for the day every morning at 8, I’m in Shanghai');
    await app.gateway.idle();
    expect(toolResultsIn(app.model.requests[1]!).join('\n')).toContain("The user's timezone isn't known yet");

    const user = await app.store.userAt('fake', 'u1');
    const [w] = await app.store.wakeups(user!.id);
    expect(w?.nextAt?.toISOString()).toBe('2026-11-30T00:00:00.000Z');

    now = new Date('2026-11-30T00:00:10Z');
    app.model.script([answer('Nothing planned today.')]);
    expect(await app.scheduler.tick()).toBe(1);
    await app.gateway.idle();
    const [again] = await app.store.wakeups(user!.id);
    expect(again?.nextAt?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    // the next turn sees it among the reminders it has set
    expect(sent(app.model.requests.at(-1)!)).toContain('0 8 * * *');
  });

  it('refuses a time already past and cancels on request', async () => {
    const now = new Date('2026-11-29T02:00:00Z');
    app = await startApp({ now: () => now });
    app.model.script([
      calls(fauxToolCall('reminder_set', { at: '2026-11-28T09:00:00+08:00', note: 'x' })),
      calls(fauxToolCall('reminder_set', { at: '2026-11-30T09:00:00+08:00', note: 'Hand in the report' })),
      ctx => calls(fauxToolCall('reminder_cancel', { id: /rem_[a-z0-9]+/.exec(toolResultsIn(ctx).join('\n'))![0] })),
      answer('Cancelled.'),
    ]);
    await app.chat.write('Remind me to hand in the report, actually never mind');
    await app.gateway.idle();
    expect(toolResultsIn(app.model.requests[1]!).join('\n')).toContain('has already passed');
    const user = await app.store.userAt('fake', 'u1');
    expect(await app.store.wakeups(user!.id)).toEqual([]);
  });
});
