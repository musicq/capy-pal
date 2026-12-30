import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { HISTORY_BUDGET } from '../src/agent/compact.ts';
import { readsAsThinking } from '../src/agent/thinking.ts';
import { newId } from '../src/store/index.ts';
import type { Tool } from '../src/agent/tools.ts';
import { messages, summaries, turns } from '../src/store/schema.ts';
import { answer, calls, fauxToolCall, lastSaid, sent, startApp, toolResultsIn, type App } from './helpers.ts';

let app: App;
afterEach(async () => {
  await app?.stop();
  app = undefined as unknown as App;
});

const lookup: Tool = {
  spec: { name: 'lookup', description: 'Looks it up', inputSchema: { type: 'object', properties: {} }, risk: 'read' },
  run: () => ({ content: 'found' }),
};

const userId = async () => (await app.store.userAt('fake', 'u1'))!.id;

describe('what a turn is shown', () => {
  it('puts what the user just wrote right after the conversation, and the turn’s context before it', async () => {
    const now = new Date('2026-12-15T15:52:00Z');
    app = await startApp({ now: () => now });
    app.model.script([
      calls(fauxToolCall('profile_set', { timezone: 'Asia/Shanghai' })),
      calls(
        fauxToolCall('reminder_set', {
          cron: '0 8 * * *',
          note: 'News every morning at 8, in English, a link with each item',
        }),
      ),
      answer('For the reading nook you just described, snug or cosy fits best.'),
      answer('Inviting works too, a little warmer.'),
    ]);
    await app.chat.write('Which word fits a reading nook by the window?');
    await app.gateway.idle();
    await app.chat.write('I went with inviting');
    await app.gateway.idle();

    const request = app.model.requests.at(-1)!;
    const [before, last] = request.messages.slice(-2);
    // nothing between their reply and the answer it replies to: no page of reminders, no clock
    expect(before).toMatchObject({ role: 'assistant' });
    expect(JSON.stringify(before)).toContain('snug or cosy fits best');
    expect(lastSaid(request)).toMatch(/^\[\d\d-\d\d \d\d:\d\d\] I went with inviting$/);
    expect(last).toMatchObject({ role: 'user' });
    // the table and the day are in the system prompt, as this turn's context
    const system = sent({ ...request, messages: request.messages.filter(m => m.role === 'system') });
    expect(system).toContain('<this_turn>');
    expect(system).toContain('News every morning at 8');
    expect(system).toContain('Today is 2026-12-15 Tue (UTC+08:00)');
  });

  it('says nothing more once it chose to pass, even with other calls in the same step', async () => {
    app = await startApp();
    app.model.script([answer('Morning.')]);
    await app.chat.write('Good morning');
    await app.gateway.idle();

    // new mail it doesn't think worth a word: it passes and tidies up in one step, then would narrate
    app.model.script([
      fauxAssistantMessage(
        [
          fauxText('Nothing worth disturbing them over.'),
          fauxToolCall('memory_save', { text: 'Subscribes to Rust Weekly' }),
          fauxToolCall('pass', {}),
        ],
        { stopReason: 'toolUse' },
      ),
      answer('(Noted, did not disturb them.)'),
    ]);
    await app.gateway.wake(await userId(), '1 new mail(s) arrived in Gmail: Rust Weekly');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Morning.']);
    // the step that passed ended the turn: no call to narrate what it did
    expect(app.model.requests).toHaveLength(2);
    expect(app.model.pending()).toBe(1);
  });

  it('keeps going to finish a call that failed next to `tell`, without telling what it did', async () => {
    app = await startApp();
    app.model.script([answer('Morning.')]);
    await app.chat.write('Good morning');
    await app.gateway.idle();

    app.model.script([
      calls(
        fauxToolCall('tell', { text: 'A CI run failed on the website repo.' }),
        fauxToolCall('mind_keep', { text: 'too long '.repeat(40) }),
      ),
      calls(fauxToolCall('mind_keep', { text: 'Website repo CI failed, told them' })),
      answer('Told them, and updated what is on my mind.'),
    ]);
    await app.gateway.wake(await userId(), '1 new mail(s) arrived in Gmail: CI failed');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Morning.', 'A CI run failed on the website repo.']);
    // once the retry worked there was nothing left to do: no call to narrate it
    expect(app.model.requests).toHaveLength(3);
    expect(app.model.pending()).toBe(1);
  });
});

describe('notes taken along with the answer', () => {
  const note = (text = 'Playing a hard game, stuck on the second boss') => fauxToolCall('mind_keep', { text });
  const says = (text: string, ...c: ReturnType<typeof fauxToolCall>[]) =>
    fauxAssistantMessage([fauxText(text), ...c], { stopReason: 'toolUse' });

  it('end the turn: the model isn’t asked for more once it has answered', async () => {
    app = await startApp();
    app.model.script([
      says('Roll towards him, not away.', note(), fauxToolCall('memory_save', { text: 'Plays on a controller' })),
      answer('Ignore this line, that was already answered.'),
    ]);
    await app.chat.write('How do I beat the second boss?');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Roll towards him, not away.']);
    expect(app.model.pending()).toBe(1);
  });

  it('that failed are taken again, and then the turn ends', async () => {
    app = await startApp();
    app.model.script([
      says('Roll towards him, not away.', note('too long '.repeat(40))),
      calls(note()),
      answer('Shortened it and noted.'),
    ]);
    await app.chat.write('How do I beat the second boss?');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Roll towards him, not away.']);
    expect(app.model.pending()).toBe(1);
  });

  it('don’t end it while the answer is still owed', async () => {
    app = await startApp({ tools: [lookup] });
    app.model.script([
      says('Looking it up, a minute.', fauxToolCall('lookup', {}), note()),
      calls(note()),
      answer('Roll towards him, not away.'),
    ]);
    await app.chat.write('How do I beat the second boss?');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Looking it up, a minute.', 'Roll towards him, not away.']);
  });
});

describe('thinking written into the answer', () => {
  const thinking =
    'The key is in the tower? Hmm, no.\n\nLet me recall: there are four towers. He probably means the bell towers. Keep it short.';

  it('is dropped, and the model asked again', async () => {
    app = await startApp();
    app.model.script([answer(`${thinking}It is under the tallest tower.`), answer('Under the tallest bell tower.')]);
    await app.chat.write('Where is the key?');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Under the tallest bell tower.']);
    // the second request is the first again: nothing of the dropped one is in it
    expect(app.model.requests[1]!.messages).toEqual(app.model.requests[0]!.messages);
    const [turn] = await app.db.select().from(turns);
    expect(turn).toMatchObject({ outcome: 'done', steps: 1 });
    expect(turn!.usage![0]!.calls).toBe(2);
  });

  it('goes back to the model as thinking when the step also calls tools, which run', async () => {
    app = await startApp({ tools: [lookup] });
    app.model.script([
      fauxAssistantMessage([fauxText(thinking), fauxToolCall('lookup', {})], { stopReason: 'toolUse' }),
      answer('Under the tallest bell tower.'),
    ]);
    await app.chat.write('Where is the key?');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Under the tallest bell tower.']);
    const next = app.model.requests[1]!;
    expect(toolResultsIn(next)).toEqual(['found']);
    expect(next.messages.findLast(m => m.role === 'assistant')!.content).toMatchObject([
      { type: 'thinking', thinking },
      { type: 'toolCall', name: 'lookup' },
    ]);
  });

  it('is taken as meant when it comes back a third time', async () => {
    app = await startApp();
    const monologue = 'Hmm. Let me think. To be, or not to be?';
    app.model.script([answer(monologue), answer(monologue), answer(monologue), answer('never asked for')]);
    await app.chat.write('Write me a line for an actor who hesitates');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual([monologue]);
    expect(app.model.pending()).toBe(1);
  });

  it('is told from a normal reply by more than one mark', () => {
    for (const text of [
      thinking,
      '不过我猜他指的是北边那座塔？\n\nHmm，那座塔在湖的东边。',
      '等等，不是这个。用户问的是钥匙在哪。',
      'The blue one works too.\n\nNow write concise answer. Let me be accurate about the price.',
    ])
      expect(readsAsThinking(text), text).toBe(true);
    for (const text of [
      'Let me check, two minutes.',
      '我先查一下，两分钟。',
      'Hmm, that one is a matter of taste.',
      'She said the parcel arrives on Friday.',
      '他说的是下周三，不是这周三。',
      'Actually the museum is closed on Mondays; go on Tuesday.',
    ])
      expect(readsAsThinking(text), text).toBe(false);
  });
});

describe('a reaction from the user', () => {
  it('is their answer: a 👍 on a question is a yes, and it stays in the conversation', async () => {
    app = await startApp();
    app.model.script([answer('Shall I remind you at 8 tomorrow to hand in the report?')]);
    await app.chat.write('The report is due tomorrow');
    await app.gateway.idle();

    app.model.script([
      calls(fauxToolCall('reminder_set', { at: '2026-12-31T08:00:00Z', note: 'Remind them to hand in the report' })),
      answer('OK, I will remind you at 8 tomorrow morning.'),
    ]);
    await app.chat.react(app.chat.lastId()!, '👍');
    await app.gateway.idle();
    const asked = app.model.requests[1]!;
    expect(lastSaid(asked)).toMatch(
      /^\[\d\d-\d\d \d\d:\d\d\] \(reacted 👍 to “Shall I remind you at 8 tomorrow to hand in the report\?”\)$/,
    );
    expect(app.chat.texts()).toEqual([
      'Shall I remind you at 8 tomorrow to hand in the report?',
      'OK, I will remind you at 8 tomorrow morning.',
    ]);

    // what they wrote always gets an answer: saying nothing is only for a reaction alone
    app.model.script([calls(fauxToolCall('pass', {})), answer('At 8.')]);
    await app.chat.write('What time was it again?');
    await app.gateway.idle();
    const later = app.model.requests.at(-1)!;
    expect(toolResultsIn(later).join('\n')).toContain('Tool pass not found');
    expect(sent(later)).toContain('(reacted 👍 to');
    expect(app.chat.texts().at(-1)).toBe('At 8.');
  });

  it('can be let be: the agent says nothing back to a reaction that needs no word', async () => {
    app = await startApp();
    app.model.script([answer('Today’s news: …')]);
    await app.chat.write('What’s in the news today?');
    await app.gateway.idle();

    app.model.script([calls(fauxToolCall('pass', {})), answer('You’re welcome!')]);
    await app.chat.react(app.chat.lastId()!, '❤');
    await app.gateway.idle();
    expect(app.chat.texts()).toEqual(['Today’s news: …']);
    expect(app.model.pending()).toBe(1);
  });
});

describe('folding the earlier conversation', () => {
  /** a few days of talk, older than anything the test says: one turn per exchange */
  async function pastDays(id: string, pairs: number) {
    const start = Date.parse('2026-12-01T01:00:00Z');
    const rows = Array.from({ length: pairs }, (_, n) => {
      const turnId = `old-${n}`;
      const at = new Date(start + n * 3_600_000);
      const said = `Thing ${n}: ${'we talked about a long topic, '.repeat(16)}`;
      return [
        {
          id: newId('msg'),
          userId: id,
          direction: 'in' as const,
          channel: 'fake',
          address: 'u1',
          text: said,
          turnId,
          at,
        },
        {
          id: newId('msg'),
          userId: id,
          direction: 'out' as const,
          channel: 'fake',
          address: 'u1',
          text: `Reply to thing ${n}.`,
          turnId,
          at,
        },
      ];
    });
    await app.db.insert(messages).values(rows.flat());
  }

  it('folds all but the newest talk into a note once it outgrows the budget, and shows the note after', async () => {
    app = await startApp();
    app.model.script([answer('Morning.')]);
    await app.chat.write('Good morning');
    await app.gateway.idle();
    const id = await userId();
    // about 160 tokens a pair: comfortably past the budget
    await pastDays(id, Math.ceil(HISTORY_BUDGET / 120));

    app.model.script([
      answer('Right here.'),
      answer('## What we talked about\nMany things since 12-01, the first was thing 0.'),
    ]);
    await app.chat.write('You there?');
    await app.gateway.idle();
    expect(app.logs.some(l => l.startsWith('folded'))).toBe(true);

    // the fold was its own call, after the turn: the old talk went in, the newest stayed out
    const foldRequest = sent(app.model.requests.at(-1)!);
    expect(foldRequest).toContain('writing notes for your future self');
    expect(foldRequest).toContain('Thing 0:');
    expect(foldRequest).not.toContain('You there?');
    const [note] = await app.db.select().from(summaries);
    expect(note!.text).toContain('the first was thing 0');

    app.model.script([answer('I do.')]);
    await app.chat.write('Remember what we talked about first?');
    await app.gateway.idle();
    const next = sent(app.model.requests.at(-1)!);
    expect(next).toContain('<earlier_conversation');
    expect(next).toContain('the first was thing 0');
    expect(next).not.toContain('Thing 0:');
    // the newest exchanges are still there word for word
    expect(next).toContain('You there?');
    expect(next).toContain('Right here.');
  });

  it('leaves the conversation as it is when the fold fails, and tries again next time', async () => {
    app = await startApp();
    app.model.script([answer('Morning.')]);
    await app.chat.write('Good morning');
    await app.gateway.idle();
    await pastDays(await userId(), Math.ceil(HISTORY_BUDGET / 120));

    // nothing scripted for the fold: the model fails
    app.model.script([answer('Right here.')]);
    await app.chat.write('You there?');
    await app.gateway.idle();
    expect(app.logs.some(l => l.startsWith('fold failed'))).toBe(true);
    expect(await app.db.select().from(summaries)).toHaveLength(0);

    app.model.script([answer('Still here.'), answer('## What we talked about\nA lot.')]);
    await app.chat.write('Still there?');
    await app.gateway.idle();
    expect(await app.db.select().from(summaries)).toHaveLength(1);
  });

  /** talk past the budget, then a message whose fold meets a content filter that refuses what `refuses` says */
  async function foldThroughFilter(refuses: (said: string, call: number) => boolean) {
    app = await startApp();
    app.model.script([answer('Morning.')]);
    await app.chat.write('Good morning');
    await app.gateway.idle();
    await pastDays(await userId(), Math.ceil(HISTORY_BUDGET / 120));
    const folds: string[] = [];
    app.model.script([
      answer('Right here.'),
      ...Array.from({ length: 100 }, () => (context: Parameters<typeof lastSaid>[0]) => {
        const said = lastSaid(context);
        folds.push(said);
        return refuses(said, folds.length)
          ? fauxAssistantMessage(fauxText('## What we'), {
              stopReason: 'error',
              errorMessage: 'Provider finish_reason: content_filter',
            })
          : answer('## What we talked about\nMany things.');
      }),
    ]);
    await app.chat.write('You there?');
    await app.gateway.idle();
    return folds;
  }

  it('leaves out only the messages the content filter refuses, and says in the note that they are missing', async () => {
    const folds = await foldThroughFilter(said => /Thing 7:|Reply to thing 40\./.test(said));

    const last = folds.at(-1)!;
    expect(last).not.toContain('Thing 7:');
    expect(last).not.toContain('Reply to thing 40.');
    expect(last.match(/could not be included/g)).toHaveLength(2);
    // everything around them is still in it
    for (const kept of ['Thing 6:', 'Reply to thing 7.', 'Thing 8:', 'Thing 40:', 'Thing 41:'])
      expect(last).toContain(kept);

    const [note, ...more] = await app.db.select().from(summaries);
    expect(more).toHaveLength(0);
    expect(note!.text).toContain('Many things.');
    expect(note!.text).toMatch(/Missing from these notes: 2 of the messages from 12-01 08:00, 12-02 17:00\./);
    // what the search cost is counted with the note
    expect(note!.usage![0]!.calls).toBe(folds.length);
    expect(app.logs.some(l => l.startsWith('folded') && l.includes('"leftOut":2'))).toBe(true);
  });

  it('finds them even when the filter lets them through once', async () => {
    // calls 2 and 3 are the first look at the two halves
    const folds = await foldThroughFilter((said, call) => (call > 3 && said.includes('Thing 7:')) || call === 1);
    expect(folds.at(-1)).not.toContain('Thing 7:');
    const [note] = await app.db.select().from(summaries);
    expect(note!.text).toContain('Missing from these notes: 1 of the messages');
  });

  it('gives up after a bounded number of calls when the filter refuses everything', async () => {
    const folds = await foldThroughFilter(() => true);
    expect(folds.length).toBeLessThanOrEqual(61);
    expect(app.logs.some(l => l.startsWith('fold failed') && l.includes('too many places'))).toBe(true);
    expect(await app.db.select().from(summaries)).toHaveLength(0);
  });
});
