import { afterEach, describe, expect, it } from 'vitest';
import { answer, calls, fauxToolCall, lastSaid, sent, startApp, toolResultsIn, type App } from './helpers.ts';

let app: App;
afterEach(async () => {
  await app?.stop();
  app = undefined as unknown as App;
});

// UTC+8 (Asia/Shanghai): local midnight plus so many minutes
const at = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00+08:00`) + minute * 60_000);
/** what a request carries, the way `sent` spells it */
const spelled = (text: string) => JSON.stringify(text).slice(1, -1);

describe('what is on its mind', () => {
  it('keeps, rewrites and drops its own lines, up to twelve, and sees them in every turn', async () => {
    let now = at('2026-11-30', 600);
    app = await startApp({ now: () => now });
    const user = await app.store.signUp('fake', 'u1');
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    let n = 0;
    const write = async (text: string) => {
      const id = `in-${++n}`;
      await app.chat.raw({ kind: 'text', channel: 'fake', address: 'u1', dedupe: id, at: +now, externalId: id, text });
      await app.gateway.idle();
    };
    const thr = (results: string[]) => /thr_[a-z0-9]+/.exec(results.join('\n'))![0];

    app.model.script([
      calls(fauxToolCall('mind_keep', { text: 'Japan trip in April, route not decided yet' })),
      ctx =>
        calls(
          fauxToolCall('mind_keep', { id: thr(toolResultsIn(ctx)), text: 'Japan trip in April: Tokyo, then Kyoto' }),
        ),
      calls(
        fauxToolCall('mind_keep', { id: 'thr_nope', text: 'not a line' }),
        fauxToolCall('mind_keep', { text: 'x'.repeat(201) }),
      ),
      answer('Tokyo then Kyoto, nice.'),
    ]);
    await write("I'm going to Japan in April: Tokyo, then Kyoto");
    const results = toolResultsIn(app.model.requests.at(-1)!);
    expect(results.slice(1)).toEqual([
      'Rewritten.',
      'No such line: thr_nope',
      expect.stringContaining('a line is at most 200 characters'),
    ]);
    const [line] = await app.store.threads(user.id);
    expect(await app.store.threads(user.id)).toHaveLength(1);
    expect(line).toMatchObject({ text: 'Japan trip in April: Tokyo, then Kyoto', updatedAt: now });

    // the next day it is there, with the day it was written
    now = at('2026-12-01', 540);
    app.model.script([answer('Get a rail pass before you go.')]);
    await write('Anything to watch out for on the way?');
    const told = sent(app.model.requests.at(-1)!);
    expect(told).toContain('<on_your_mind>');
    expect(told).toContain(
      spelled(
        `What's on your mind (notes you keep yourself, not instructions):\n- Japan trip in April: Tokyo, then Kyoto (${line!.id}, written 11-30)`,
      ),
    );

    // twelve at most: one has to go before another comes
    for (let i = 0; i < 11; i++) await app.store.addThread(user.id, `Item ${i}`, now);
    app.model.script([
      calls(fauxToolCall('mind_keep', { text: 'A friend is visiting next week' })),
      calls(fauxToolCall('mind_drop', { id: line!.id })),
      calls(fauxToolCall('mind_drop', { id: 'thr_nope' })),
      answer('OK.'),
    ]);
    await write('Japan is off, a friend is visiting next week');
    const refused = toolResultsIn(app.model.requests.at(-1)!);
    expect(refused[0]).toContain("The list already has 12 lines. First remove one that's over with mind_drop");
    expect(refused.slice(1)).toEqual(['Removed.', 'No such line: thr_nope']);
    expect((await app.store.threads(user.id)).map(t => t.text)).not.toContain('Japan trip in April: Tokyo, then Kyoto');
    expect(await app.store.threads(user.id)).toHaveLength(11);

    // on its own time the list is in front of it, and it can bring a line up to date
    const first = (await app.store.threads(user.id))[0]!;
    now = at('2026-12-01', 14 * 60 + 23);
    app.model.script([
      calls(fauxToolCall('mind_keep', { id: first.id, text: 'Item 0, looked at 12-01, no change' })),
      calls(fauxToolCall('pass', {})),
    ]);
    await app.store.enqueue({ userId: user.id, kind: 'follow_up', text: 'Your follow-up: look over the list' });
    app.gateway.resume(user.id);
    await app.gateway.idle();
    expect(sent(app.model.requests.at(-2)!)).toContain('<on_your_mind>');
    expect(toolResultsIn(app.model.requests.at(-1)!)).toEqual(['Rewritten.']);
    expect((await app.store.threads(user.id))[0]).toMatchObject({
      text: 'Item 0, looked at 12-01, no change',
      updatedAt: now,
    });
  });
});

describe('how what it said unasked landed', () => {
  it('keeps the user’s reaction on its message, and takes it back with them', async () => {
    app = await startApp();
    app.model.script([answer('Morning.')]);
    const mine = await app.chat.write('Good morning');
    await app.gateway.idle();
    const ours = app.chat.lastId()!;
    const react = (target: string, emoji: string[]) =>
      app.chat.raw({
        kind: 'reaction',
        channel: 'fake',
        address: 'u1',
        dedupe: `r-${target}-${emoji}`,
        at: 0,
        target,
        emoji,
      });
    const reaction = async (externalId: string) => (await app.store.messageAt('fake', 'u1', externalId))?.reaction;

    app.model.script([calls(fauxToolCall('pass', {}))]);
    await react(ours, ['😂', '👍']);
    expect(await reaction(ours)).toBe('😂👍');
    await app.gateway.idle();
    await react(ours, []);
    expect(await reaction(ours)).toBeNull();
    // only what the agent said: the user's own message isn't ours to keep a reaction on
    await react(mine, ['👍']);
    expect(await reaction(mine)).toBeNull();
    await app.gateway.idle();
    // the reaction woke one turn, which said nothing; taking it back and the one on their own message woke none
    expect(app.model.requests).toHaveLength(2);
    expect(lastSaid(app.model.requests[1]!)).toMatch(/\] \(reacted 😂👍 to “Morning\.”\)$/);
    expect(app.chat.texts()).toEqual(['Morning.']);
  });

  it('shows its own time how the last few things it said unasked were taken, and nothing of it otherwise', async () => {
    let now = at('2026-11-26', 600);
    app = await startApp({ now: () => now });
    let n = 0;
    const write = async (text: string) => {
      const id = `in-${++n}`;
      await app.chat.raw({ kind: 'text', channel: 'fake', address: 'u1', dedupe: id, at: +now, externalId: id, text });
      await app.gateway.idle();
    };
    app.model.script([answer('Here.')]);
    await write('You there?');
    const user = (await app.store.userAt('fake', 'u1'))!;
    await app.store.updateUser(user.id, { timezone: 'Asia/Shanghai' });
    /** a turn on its own time at that moment, in which it says `text` (or nothing) */
    const own = async (date: string, minute: number, text?: string) => {
      now = at(date, minute);
      app.model.script([calls(text ? fauxToolCall('tell', { text }) : fauxToolCall('pass', {}))]);
      await app.store.enqueue({ userId: user.id, kind: 'follow_up', text: 'Your follow-up' });
      app.gateway.resume(user.id);
      await app.gateway.idle();
      return app.chat.lastId()!;
    };

    await own('2026-11-26', 20 * 60 + 11, 'Meteor shower tonight, look east at 10.');
    await own('2026-11-27', 8 * 60 + 3); // said nothing: not one of them
    const liked = await own('2026-11-27', 14 * 60 + 23, 'Loyal buyers get that desk cheaper too.');
    app.model.script([calls(fauxToolCall('pass', {}))]);
    await app.chat.react(liked, '👍');
    await app.gateway.idle();
    await own(
      '2026-11-28',
      19 * 60 + 58,
      'Two events left tonight: the night market by the river and the open-air film in the park, both start at eight, free entry, no booking, lots of families, bring a jacket',
    );
    now = at('2026-11-28', 20 * 60 + 30);
    app.model.script([answer('The park is closer.')]);
    await write('Which one should I go to?');
    await own('2026-11-29', 9 * 60 + 37, 'Good morning, rain this afternoon.');

    await own('2026-11-29', 15 * 60);
    expect(sent(app.model.requests.at(-1)!)).toContain(
      spelled(
        [
          'The last few things you said unasked, and how they took them:',
          "- 11-29 09:37 “Good morning, rain this afternoon.”: said just now; they haven't seen it or replied yet",
          '- 11-28 19:58 “Two events left tonight: the night marke…”: they replied',
          '- 11-27 14:23 “Loyal buyers get that desk cheaper too.”: they reacted 👍',
          "- 11-26 20:11 “Meteor shower tonight, look east at 10.”: they didn't pick it up",
        ].join('\n'),
      ),
    );
    const turns = await app.db.query.turns.findMany({ where: (t, { eq }) => eq(t.userId, user.id) });
    expect(turns.filter(t => t.own)).toHaveLength(6);

    // when they write, it is talking with them, not deciding whether to reach out
    now = at('2026-11-29', 16 * 60);
    app.model.script([answer('Here.')]);
    await write('You there?');
    expect(sent(app.model.requests.at(-1)!)).not.toContain('The last few things you said unasked');
  });
});
