import { afterEach, describe, expect, it } from 'vitest';
import { MAX_WATCHES } from '../src/agent/builtin/reminders.ts';
import { createComputer, type ExecResult } from '../src/computer.ts';
import { createScheduler } from '../src/gateway/scheduler.ts';
import { answer, calls, fauxToolCall, sent, startApp, toolResultsIn, type App } from './helpers.ts';

let app: App;
afterEach(async () => {
  await app?.stop();
  app = undefined as unknown as App;
});

/** A computer whose answers the test lines up: each run takes the next one, or `fallback` when none is left. */
function fakeComputer() {
  const runs: string[] = [];
  const queue: (Partial<ExecResult> | 'down')[] = [];
  let fallback: Partial<ExecResult> | 'down' = { exitCode: 1, output: 'not yet' };
  const computer = createComputer({
    url: 'https://test.invalid',
    token: 'test',
    fetch: (async (_url: string, init?: RequestInit) => {
      const next = queue.shift() ?? fallback;
      if (next === 'down') throw new Error('connect ECONNREFUSED');
      runs.push((JSON.parse(String(init!.body)) as { command: string }).command);
      return Response.json({ output: '', exitCode: 0, timedOut: false, truncated: false, ...next });
    }) as typeof fetch,
  });
  return {
    computer,
    runs,
    answers: (...r: (Partial<ExecResult> | 'down')[]) => queue.push(...r),
    always: (r: Partial<ExecResult> | 'down') => (fallback = r),
  };
}

const CHECK = 'curl -s https://fares.example/sha | jq -e ".price < 2000"';
const MIN = 60_000;

describe('watches', () => {
  let now = new Date('2026-12-01T02:00:00Z');
  const start = async (pc = fakeComputer()) => {
    now = new Date('2026-12-01T02:00:00Z');
    app = await startApp({ computer: pc.computer, now: () => now });
    const user = await app.store.signUp('fake', 'u1', {}, 1);
    return { pc, user };
  };
  const rows = (userId: string) => app.db.query.wakeups.findMany({ where: (w, { eq }) => eq(w.userId, userId) });
  const inboxOf = (userId: string) => app.db.query.inbox.findMany({ where: (i, { eq }) => eq(i.userId, userId) });
  /** one turn in which the agent calls reminder_set with each of `sets`; the results it read */
  const set = async (...sets: Record<string, string | number | boolean>[]) => {
    app.model.script([calls(...sets.map(a => fauxToolCall('reminder_set', a))), answer('OK.')]);
    await app.chat.write('Tell me when the flight drops below 2000');
    await app.gateway.idle();
    return toolResultsIn(app.model.requests.at(-1)!);
  };
  const watch = (userId: string, over: { followUp?: boolean; until?: Date } = {}) =>
    app.store.addWatch({
      userId,
      note: 'Tell them when flights to Shanghai drop below 2000',
      check: CHECK,
      everyMin: 30,
      checkAt: new Date(+now + 30 * MIN),
      until: over.until ?? new Date(+now + 14 * 86_400_000),
      followUp: over.followUp,
    });

  it('tries the check on the spot: not yet goes on the table, already there or broken does not', async () => {
    const { pc, user } = await start();
    pc.answers(
      { exitCode: 1, output: 'now 2380' },
      { exitCode: 0, output: 'now 1960 https://fares.example/sha' },
      { exitCode: 2, output: 'jq: error: syntax error' },
      { exitCode: -1, output: '', timedOut: true },
    );
    const results = await set(
      { note: 'Tell them when the flight drops below 2000', check: CHECK, every_minutes: 30 },
      { note: 'Same as above', check: CHECK },
      { note: 'Same as above', check: 'jq broken' },
      { note: 'Same as above', check: 'sleep 99' },
    );
    expect(pc.runs).toEqual([CHECK, CHECK, 'jq broken', 'sleep 99']);
    expect(results[0]).toMatch(/^Watching \(rem_\w+\): the system runs this command on your computer every 30 minutes/);
    expect(results[0]).toContain('until 2026-12-15');
    expect(results[0]).toContain('now 2380');
    expect(results[1]).toContain('The condition is already met');
    expect(results[1]).toContain('now 1960 https://fares.example/sha');
    expect(results[2]).toContain('exit code 2');
    expect(results[2]).toContain('jq: error: syntax error');
    expect(results[3]).toContain("didn't finish within 30 seconds");
    // only the one that doesn't hold yet, first run due an interval later
    expect(await rows(user.id)).toMatchObject([
      { check: CHECK, everyMin: 30, nextAt: null, checkAt: new Date(+now + 30 * MIN), status: 'active' },
    ]);
    // what a command printed is outside content
    expect((await app.db.query.turns.findMany()).at(-1)?.tainted).toBe(true);
  });

  it('refuses a user without a computer, a sixth watch, and the agent’s own when own time is off', async () => {
    app = await startApp({ now: () => now });
    const results = await set({ note: 'Tell them when the flight drops below 2000', check: CHECK });
    expect(results[0]).toContain('You have no computer of your own');
    await app.stop();

    const { pc, user } = await start();
    for (let i = 0; i < MAX_WATCHES; i++) await watch(user.id);
    await app.store.updateUser(user.id, { explore: false });
    const more = await set(
      { note: 'Watch one more', check: CHECK },
      { note: 'Just my own curiosity', check: CHECK, follow_up: true },
    );
    expect(more[0]).toContain(`The system is already watching ${MAX_WATCHES} things`);
    expect(more[1]).toContain('They turned off your own time');
    expect(pc.runs).toEqual([]);
    expect(await rows(user.id)).toHaveLength(MAX_WATCHES);
  });

  it('runs a due check quietly until the condition holds, then wakes the agent once with what it printed', async () => {
    const { pc, user } = await start();
    const w = await watch(user.id);
    expect(await app.scheduler.tick()).toBe(0); // not due
    expect(pc.runs).toEqual([]);

    now = new Date(+now + 30 * MIN);
    pc.answers({ exitCode: 1, output: 'now 2380' });
    expect(await app.scheduler.tick()).toBe(0);
    expect(pc.runs).toHaveLength(1);
    expect(app.model.requests).toHaveLength(0);
    expect(await rows(user.id)).toMatchObject([{ status: 'active', checkAt: new Date(+now + 30 * MIN) }]);
    expect(await app.scheduler.tick()).toBe(0); // the next run is half an hour off
    expect(pc.runs).toHaveLength(1);

    now = new Date(+now + 30 * MIN);
    pc.answers({ exitCode: 0, output: 'now 1960 https://fares.example/sha' });
    app.model.script([answer('Flights to Shanghai are down to 1960.')]);
    // two schedulers at the same moment: the command runs once, the agent wakes once
    const restart = createScheduler({ store: app.store, gateway: app.gateway, now: () => now });
    const fired = await Promise.all([app.scheduler.tick(), restart.tick()]);
    expect(fired[0]! + fired[1]!).toBe(1);
    expect(pc.runs).toHaveLength(2);
    await app.gateway.idle();
    expect(app.model.requests).toHaveLength(1);
    const woke = sent(app.model.requests[0]!);
    expect(woke).toContain(`What you had the system watch has a result (${w.id})`);
    expect(woke).toContain('Tell them when flights to Shanghai drop below 2000');
    expect(woke).toContain('now 1960 https://fares.example/sha');
    expect(app.chat.texts()).toEqual(['Flights to Shanghai are down to 1960.']);
    expect(await inboxOf(user.id)).toMatchObject([{ kind: 'wakeup', tainted: true }]);
    expect((await app.db.query.turns.findMany()).at(-1)?.tainted).toBe(true);
    expect(await rows(user.id)).toMatchObject([{ status: 'done', lastFiredAt: now }]);

    now = new Date(+now + 60 * MIN);
    expect(await app.scheduler.tick()).toBe(0);
    expect(pc.runs).toHaveLength(2);
  });

  it('gives up after three broken runs in a row, and lets an unreachable computer be', async () => {
    const { pc, user } = await start();
    const w = await watch(user.id);
    const next = async (r: Partial<ExecResult> | 'down') => {
      now = new Date(+now + 30 * MIN);
      pc.answers(r);
      await app.scheduler.tick();
      return (await rows(user.id))[0]!;
    };
    expect(await next({ exitCode: 2, output: 'boom' })).toMatchObject({ status: 'active', failures: 1 });
    expect(await next({ exitCode: 1 })).toMatchObject({ status: 'active', failures: 0 });
    expect(await next({ exitCode: 2, output: 'boom' })).toMatchObject({ status: 'active', failures: 1 });
    // neither a result nor the command's fault: tried again next time
    expect(await next('down')).toMatchObject({ status: 'active', failures: 1, checkAt: new Date(+now + 30 * MIN) });
    expect(pc.runs).toHaveLength(3);
    expect(await next({ exitCode: -1, timedOut: true, output: 'half' })).toMatchObject({ failures: 2 });
    expect(app.model.requests).toHaveLength(0);

    app.model.script([answer("The fare-watching command broke, I'll fix it.")]);
    expect(await next({ exitCode: 127, output: 'jq: command not found' })).toMatchObject({ status: 'done' });
    await app.gateway.idle();
    const woke = sent(app.model.requests.at(-1)!);
    expect(woke).toContain(
      `The check for what you had the system watch (${w.id}: Tell them when flights to Shanghai drop below 2000) failed 3 times in a row`,
    );
    expect(woke).toContain('jq: command not found');
    expect(await inboxOf(user.id)).toMatchObject([{ kind: 'wakeup', tainted: true }]);
  });

  it('ends at its time: the user hears of theirs, the agent’s own ends silently', async () => {
    const { pc, user } = await start();
    const until = new Date(+now + 20 * MIN);
    const theirs = await watch(user.id, { until });
    await watch(user.id, { until, followUp: true });
    now = new Date(+now + 30 * MIN);
    app.model.script([answer('Two weeks of watching and the flight never dropped below 2000. Keep watching?')]);
    expect(await app.scheduler.tick()).toBe(0);
    await app.gateway.idle();
    expect(pc.runs).toEqual([]);
    expect((await rows(user.id)).map(r => r.status)).toEqual(['done', 'done']);
    expect(app.model.requests).toHaveLength(1);
    expect(sent(app.model.requests[0]!)).toContain(
      `What you had the system watch (${theirs.id}: Tell them when flights to Shanghai drop below 2000) didn't happen by 2026-12-01 Tue 02:20 (UTC+00:00)`,
    );
    expect(await inboxOf(user.id)).toMatchObject([{ kind: 'wakeup', tainted: false }]);
  });

  it('shows on the table in a later turn, and is canceled like any reminder', async () => {
    const { pc, user } = await start();
    await set({ note: 'Tell them when the flight drops below 2000', check: CHECK, every_minutes: 45, follow_up: true });
    const [w] = await rows(user.id);
    app.model.script([calls(fauxToolCall('reminder_cancel', { id: w!.id })), answer('Stopped watching.')]);
    await app.chat.write('No need to watch the flight anymore');
    await app.gateway.idle();
    const table = sent(app.model.requests.at(-2)!);
    expect(table).toContain(
      `${w!.id} | your own idea, the system watches it for you: every 45 minutes, until 2026-12-15`,
    );
    expect(table).toContain(`command: ${CHECK.replaceAll('"', '\\"')}`);
    expect(toolResultsIn(app.model.requests.at(-1)!).join()).toContain('Cancelled.');
    expect(await rows(user.id)).toMatchObject([{ status: 'canceled' }]);
    now = new Date(+now + 60 * MIN);
    await app.scheduler.tick();
    expect(pc.runs).toHaveLength(1); // the try when it was set, nothing since
  });

  it('holds the agent’s own watch while its own time is off, and runs the user’s all the same', async () => {
    const { pc, user } = await start();
    const own = await watch(user.id, { followUp: true });
    const theirs = await watch(user.id);
    await app.store.updateUser(user.id, { explore: false });
    now = new Date(+now + 30 * MIN);
    await app.scheduler.tick();
    expect(pc.runs).toHaveLength(1); // theirs only
    const held = (await rows(user.id)).find(r => r.id === own.id);
    expect(held).toMatchObject({ status: 'active', failures: 0, checkAt: new Date(+now + 30 * MIN) });
    expect((await rows(user.id)).find(r => r.id === theirs.id)).toMatchObject({ checkAt: new Date(+now + 30 * MIN) });

    await app.store.updateUser(user.id, { explore: true });
    now = new Date(+now + 30 * MIN);
    await app.scheduler.tick();
    expect(pc.runs).toHaveLength(3);
  });

  it('holds the agent’s own watch while the user is silent, and picks it up once they write', async () => {
    const { pc, user } = await start();
    const write = async (text: string, id: string) => {
      app.model.script([answer('OK.')]);
      await app.chat.raw({ kind: 'text', channel: 'fake', address: 'u1', dedupe: id, at: +now, externalId: id, text });
      await app.gateway.idle();
    };
    await write('You there?', 'm1');
    const own = await watch(user.id, { followUp: true });
    await watch(user.id);
    // four days without a word
    now = new Date(+now + 4 * 86_400_000);
    await app.scheduler.tick();
    expect(pc.runs).toHaveLength(1); // theirs only
    expect((await rows(user.id)).find(r => r.id === own.id)).toMatchObject({
      status: 'active',
      failures: 0,
      checkAt: new Date(+now + 30 * MIN),
    });

    await write("I'm back", 'm2');
    now = new Date(+now + 30 * MIN);
    await app.scheduler.tick();
    expect(pc.runs).toHaveLength(3);
  });
});
