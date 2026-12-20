import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { HISTORY_BUDGET } from '../src/agent/compact.ts';
import { newId } from '../src/store/index.ts';
import { messages, summaries } from '../src/store/schema.ts';
import { answer, calls, fauxToolCall, lastSaid, sent, startApp, toolResultsIn, type App } from './helpers.ts';

let app: App;
afterEach(async () => {
  await app?.stop();
  app = undefined as unknown as App;
});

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
});
