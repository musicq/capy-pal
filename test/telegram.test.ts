import { describe, expect, it } from 'vitest';
import type { Inbound } from '../src/channel.ts';
import { createTelegram, splitText, toInbound } from '../src/channels/telegram.ts';

const chat = { id: 42, type: 'private' };
const from = { id: 42, is_bot: false, first_name: 'Sam', last_name: 'Lee', language_code: 'en' };

describe('telegram updates', () => {
  it('reads a text message, with who wrote and what it replies to', () => {
    const got = toInbound({
      update_id: 7,
      message: {
        message_id: 100,
        date: 1_800_000_000,
        chat,
        from,
        text: 'the one in there',
        reply_to_message: {
          message_id: 90,
          from: { id: 7, is_bot: true },
          text: 'Words with a silent k: knee, knot, knight',
        },
      },
    });
    expect(got).toEqual({
      kind: 'text',
      channel: 'telegram',
      address: '42',
      dedupe: '7',
      at: 1_800_000_000_000,
      externalId: '100',
      text: 'the one in there',
      replyTo: '90',
      quoted: { by: 'agent', text: 'Words with a silent k: knee, knot, knight' },
      sender: { name: 'Sam Lee', language: 'en' },
    });
  });

  it('hands over what a reply quotes: a picture with its caption, a marked stretch, a message from another chat', () => {
    const reply = (extra: Record<string, unknown>) => {
      const got = toInbound({
        update_id: 9,
        message: { message_id: 101, date: 1_800_000_000, chat, from, text: 'this one', ...extra },
      });
      return got?.kind === 'text' ? got.quoted : undefined;
    };
    // the user's own earlier photo: its kind and caption
    expect(
      reply({
        reply_to_message: { message_id: 80, from, caption: 'Invoice', photo: [{ file_id: 's' }, { file_id: 'l' }] },
      }),
    ).toEqual({ by: 'user', text: 'Invoice', media: [{ kind: 'image' }] });
    // a file keeps its name; only part of the text was marked
    expect(
      reply({
        reply_to_message: {
          message_id: 81,
          from: { id: 7, is_bot: true },
          text: 'Out Saturday, back Sunday',
          document: { file_id: 'd', file_name: 'itinerary.pdf' },
        },
        quote: { text: 'back Sunday', position: 14 },
      }),
    ).toEqual({
      by: 'agent',
      text: 'Out Saturday, back Sunday',
      part: 'back Sunday',
      media: [{ kind: 'file', name: 'itinerary.pdf' }],
    });
    // quoted from somewhere else: who wrote it, and that it isn't the user's
    expect(
      reply({
        external_reply: {
          origin: { type: 'user', sender_user: { id: 5, first_name: 'Ann' } },
          photo: [{ file_id: 'p' }],
        },
        quote: { text: 'Pay by Friday' },
      }),
    ).toEqual({ by: 'other', name: 'Ann', part: 'Pay by Friday', media: [{ kind: 'image' }] });
    expect(reply({})).toBeUndefined();
  });

  it('says when a message was passed on from someone else, and from whom', () => {
    const forwarded = (origin: Record<string, unknown>) => {
      const got = toInbound({
        update_id: 10,
        message: {
          message_id: 102,
          date: 1_800_000_000,
          chat,
          from,
          text: 'Send me the verification code',
          forward_origin: origin,
        },
      });
      return got?.kind === 'text' ? got.forwarded : undefined;
    };
    expect(forwarded({ type: 'user', sender_user: { id: 5, first_name: 'Ann', last_name: 'Lee' } })).toEqual({
      name: 'Ann Lee',
    });
    expect(forwarded({ type: 'hidden_user', sender_user_name: 'Someone' })).toEqual({ name: 'Someone' });
    expect(forwarded({ type: 'channel', chat: { id: -1, title: 'Flight Deals' }, message_id: 3 })).toEqual({
      name: 'Flight Deals',
    });
    expect(forwarded({ type: 'hidden_user' })).toEqual({});
  });

  it('reads media as attachments, with the caption as the text and the largest photo', () => {
    const photo = toInbound({
      update_id: 8,
      message: {
        message_id: 101,
        date: 1,
        chat,
        from,
        caption: 'Look at this',
        photo: [
          { file_id: 'small', file_size: 10 },
          { file_id: 'big', file_size: 900 },
        ],
      },
    });
    expect(photo).toMatchObject({ text: 'Look at this', attachments: [{ kind: 'image', ref: 'big', size: 900 }] });
    const voice = toInbound({
      update_id: 9,
      message: { message_id: 102, date: 1, chat, from, voice: { file_id: 'v', duration: 4, mime_type: 'audio/ogg' } },
    });
    expect(voice).toMatchObject({ text: '', attachments: [{ kind: 'voice', ref: 'v', durationS: 4 }] });
  });

  it('reads a reaction on a message as the user’s reactions on it now', () => {
    const got = toInbound({
      update_id: 10,
      message_reaction: {
        chat,
        message_id: 100,
        date: 2,
        old_reaction: [],
        new_reaction: [
          { type: 'emoji', emoji: '👍' },
          { type: 'custom_emoji', custom_emoji_id: 'x' },
        ],
      },
    });
    expect(got).toEqual({
      kind: 'reaction',
      channel: 'telegram',
      address: '42',
      dedupe: '10',
      at: 2000,
      target: '100',
      emoji: ['👍'],
    });
  });

  it('takes nothing from groups, other bots, or messages with nothing in them', () => {
    const group = { id: -5, type: 'group' };
    expect(
      toInbound({ update_id: 1, message: { message_id: 1, date: 1, chat: group, from, text: 'hi' } }),
    ).toBeUndefined();
    expect(
      toInbound({
        update_id: 2,
        message: { message_id: 2, date: 1, chat, from: { ...from, is_bot: true }, text: 'hi' },
      }),
    ).toBeUndefined();
    expect(
      toInbound({ update_id: 3, message: { message_id: 3, date: 1, chat, from, new_chat_title: 'x' } }),
    ).toBeUndefined();
    expect(
      toInbound({ update_id: 4, edited_message: { message_id: 4, date: 1, chat, from, text: 'hi' } }),
    ).toBeUndefined();
  });
});

describe('splitting long text', () => {
  it('keeps a short text whole and cuts a long one at a paragraph', () => {
    expect(splitText('short', 10)).toEqual(['short']);
    const a = 'a'.repeat(60);
    const b = 'b'.repeat(60);
    expect(splitText(`${a}\n\n${b}`, 100)).toEqual([a, b]);
    const long = 'x'.repeat(250);
    expect(splitText(long, 100).map(p => p.length)).toEqual([100, 100, 50]);
  });
});

/** A Bot API that answers from a list and records what it was asked. */
function fakeApi(answers: Record<string, (body: any) => unknown>) {
  const asked: { method: string; body: any }[] = [];
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').at(-1)!;
    const body = JSON.parse(String(init?.body ?? '{}'));
    asked.push({ method, body });
    const result = answers[method]?.(body);
    return new Response(
      JSON.stringify(
        result instanceof Error ? { ok: false, error_code: 400, description: result.message } : { ok: true, result },
      ),
    );
  }) as typeof fetch;
  return { asked, fetch: fetchFake };
}

describe('telegram sending', () => {
  it('only asks for a preview on an intentionally shared page', async () => {
    const api = fakeApi({ sendMessage: () => ({ message_id: 1 }) });
    const tg = createTelegram({ token: 'T', fetch: api.fetch });
    await tg.send('42', { kind: 'text', text: 'https://example.com/connect/secret' });
    await tg.send('42', { kind: 'text', text: 'https://example.com/whats-on', preview: true });
    expect(api.asked.map(call => call.body.link_preview_options.is_disabled)).toEqual([true, false]);
  });
  it('sends text in pieces, a reaction without the variation selector, and typing', async () => {
    let id = 500;
    const api = fakeApi({
      sendMessage: () => ({ message_id: ++id }),
      setMessageReaction: () => true,
      sendChatAction: () => true,
    });
    const tg = createTelegram({ token: 'T', fetch: api.fetch });

    const long = `${'a'.repeat(4000)}\n\n${'b'.repeat(4000)}`;
    expect(await tg.send('42', { kind: 'text', text: long })).toEqual({ externalIds: ['501', '502'] });
    expect(api.asked.map(a => a.body.text.length)).toEqual([4000, 4000]);
    expect(api.asked[0]!.body.chat_id).toBe(42);

    await tg.send('42', { kind: 'reaction', target: '100', emoji: '❤️' });
    expect(api.asked.at(-1)).toEqual({
      method: 'setMessageReaction',
      body: { chat_id: 42, message_id: 100, reaction: [{ type: 'emoji', emoji: '❤' }] },
    });
    await tg.send('42', { kind: 'typing' });
    expect(api.asked.at(-1)).toEqual({ method: 'sendChatAction', body: { chat_id: 42, action: 'typing' } });
  });
});

describe('telegram polling', () => {
  it('asks for reactions, hands updates over in order and acknowledges only what was stored', async () => {
    const stop = new AbortController();
    const updates = [
      { update_id: 1, message: { message_id: 10, date: 1, chat, from, text: 'one' } },
      { update_id: 2, message: { message_id: 11, date: 1, chat, from, text: 'two' } },
    ];
    let polls = 0;
    const api = fakeApi({
      getUpdates: body => {
        polls += 1;
        // everything not yet acknowledged, as Telegram does
        const pending = updates.filter(u => u.update_id >= (body.offset ?? 0));
        if (polls >= 3) stop.abort();
        return pending;
      },
    });
    const tg = createTelegram({ token: 'T', fetch: api.fetch, pollSeconds: 0 });
    const got: Inbound[] = [];
    await tg.start(async m => {
      got.push(m);
    }, stop.signal);

    expect(api.asked[0]!.body.allowed_updates).toEqual(['message', 'message_reaction']);
    expect(got.map(m => m.kind === 'text' && m.text)).toEqual(['one', 'two']);
    expect(api.asked.map(a => a.body.offset)).toEqual([undefined, 3, 3]);
  });
});
