/**
 * Telegram, through the Bot API (checked against Bot API 10.5, 2026-11-22). Long polling: no public address needed.
 * Private chats only; a bot added to a group stays silent there.
 *
 * - in: text (and captions), photos / videos / voice / audio / documents as attachments, and reactions on our messages
 *   (`message_reaction` must be asked for in `allowed_updates`, it is not sent by default);
 * - out: plain text split at 4096 characters, one reaction per message from Telegram's fixed set, "typing", and
 *   pictures / video / audio / files (a bot may download 20 MB and upload 50 MB).
 *
 * An update is acknowledged (the offset moves past it) only after `receive` stored it. After a restart Telegram sends
 * the unacknowledged ones again, and the gateway drops what it has already seen.
 */
import type { Attachment, Channel, Inbound, Outbound, OutboundMedia, Quoted } from '../channel.ts';

export const TELEGRAM = 'telegram';
const MAX_TEXT = 4096;
/** seconds one getUpdates call waits for something to arrive */
const POLL_S = 50;
const MAX_CAPTION = 1024;
/** Telegram takes a photo up to 10 MB; a larger picture goes as a file */
const MAX_PHOTO = 10 * 1024 * 1024;

/** How each kind is sent: the method and the name of the field its bytes go in. */
const SENDERS: Record<OutboundMedia['kind'], [method: string, field: string]> = {
  image: ['sendPhoto', 'photo'],
  video: ['sendVideo', 'video'],
  audio: ['sendAudio', 'audio'],
  voice: ['sendVoice', 'voice'],
  file: ['sendDocument', 'document'],
};

export interface TelegramOptions {
  token: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  log?: (line: string, detail?: unknown) => void;
  /** seconds a getUpdates call waits; tests use 0 */
  pollSeconds?: number;
}

type Data = Record<string, any>;

export class TelegramError extends Error {
  code: number;
  retryAfter?: number;
  constructor(method: string, code: number, description: string, retryAfter?: number) {
    super(`telegram ${method}: ${code} ${description}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/**
 * What a bot may react with: the emoji of ReactionTypeEmoji, as Bot API 10.5 lists them. They carry no variation
 * selector (❤️ is ❤ here); anything else the API refuses with REACTION_INVALID.
 */
export const TELEGRAM_REACTIONS: readonly string[] = (
  '👍 👎 ❤ 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 ' +
  '👨‍💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡'
).split(' ');

export interface Telegram extends Channel {
  /** The bot's own username, for the link that opens a chat with it. */
  me(): Promise<{ username: string }>;
}

export function createTelegram(options: TelegramOptions): Telegram {
  const http = options.fetch ?? fetch;
  const base = `${options.baseUrl ?? 'https://api.telegram.org'}/bot${options.token}`;
  const log = options.log ?? (() => {});
  const pollS = options.pollSeconds ?? POLL_S;
  const fileBase = `${options.baseUrl ?? 'https://api.telegram.org'}/file/bot${options.token}`;

  const answered = async (method: string, res: Response): Promise<any> => {
    const data = (await res.json().catch(() => ({}))) as Data;
    if (!data.ok)
      throw new TelegramError(
        method,
        data.error_code ?? res.status,
        data.description ?? res.statusText,
        data.parameters?.retry_after,
      );
    return data.result;
  };

  /** A call that carries a file: multipart instead of JSON. */
  async function upload(method: string, fields: Data, field: string, media: OutboundMedia): Promise<any> {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.set(k, String(v));
    const blob = new Blob([media.bytes as Uint8Array<ArrayBuffer>], media.mimeType ? { type: media.mimeType } : {});
    form.set(field, blob, media.name);
    return answered(
      method,
      await http(`${base}/${method}`, { method: 'POST', body: form, signal: AbortSignal.timeout(180_000) }),
    );
  }

  async function api(method: string, body: Data, signal?: AbortSignal): Promise<any> {
    const res = await http(`${base}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(30_000),
    });
    return answered(method, res);
  }

  let username: string | undefined;
  return {
    id: TELEGRAM,
    capabilities: { reactions: TELEGRAM_REACTIONS, typing: true, media: true, maxText: MAX_TEXT },

    async fetch(ref) {
      const file = await api('getFile', { file_id: ref });
      const res = await http(`${fileBase}/${file.file_path}`, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`telegram file download: ${res.status}`);
      return { bytes: new Uint8Array(await res.arrayBuffer()), name: String(file.file_path).split('/').at(-1) };
    },

    async me() {
      const bot = await api('getMe', {});
      return { username: String(bot.username) };
    },

    // a deep link: opening it shows Start, and Start sends "/start <code>"
    async invite(code) {
      username ??= (await this.me()).username;
      return `https://t.me/${username}?start=${code}`;
    },

    async start(receive, signal) {
      let offset: number | undefined;
      while (!signal.aborted) {
        let batch: Data[];
        try {
          batch = await api(
            'getUpdates',
            { offset, timeout: pollS, allowed_updates: ['message', 'message_reaction'] },
            AbortSignal.any([signal, AbortSignal.timeout((pollS + 15) * 1000)]),
          );
        } catch (e) {
          if (signal.aborted) return;
          // a wrong token never gets better; anything else (network, 429, 5xx) does
          if (e instanceof TelegramError && (e.code === 401 || e.code === 404)) throw e;
          log('telegram poll failed', { error: String(e) });
          await sleep(((e instanceof TelegramError && e.retryAfter) || 3) * 1000, signal);
          continue;
        }
        for (const update of batch) {
          const inbound = toInbound(update);
          try {
            if (inbound) await receive(inbound);
          } catch (e) {
            // not stored: leave it unacknowledged, so Telegram sends it (and what follows) again
            log('telegram update not stored', { update: update.update_id, error: String(e) });
            await sleep(3_000, signal);
            break;
          }
          offset = update.update_id + 1;
        }
      }
    },

    async send(address, out: Outbound) {
      const chat_id = Number(address);
      if (out.kind === 'typing') {
        await api('sendChatAction', { chat_id, action: 'typing' });
        return { externalIds: [] };
      }
      if (out.kind === 'reaction') {
        await api('setMessageReaction', {
          chat_id,
          message_id: Number(out.target),
          reaction: out.emoji ? [{ type: 'emoji', emoji: out.emoji.replaceAll('\uFE0F', '') }] : [],
        });
        return { externalIds: [] };
      }
      if (out.kind === 'media') {
        // a caption has its own, shorter limit: one that doesn't fit follows as a message
        const caption = out.caption && out.caption.length <= MAX_CAPTION ? out.caption : undefined;
        const big = out.media.kind === 'image' && out.media.bytes.length > MAX_PHOTO;
        const [method, field] = SENDERS[big ? 'file' : out.media.kind];
        let sent: Data;
        try {
          sent = await upload(method, { chat_id, caption }, field, out.media);
        } catch (e) {
          // Telegram is picky about what counts as a photo, a video or a voice note; anything goes as a file
          if (method === 'sendDocument' || !(e instanceof TelegramError) || e.code !== 400) throw e;
          sent = await upload('sendDocument', { chat_id, caption }, 'document', out.media);
        }
        const ids = [String(sent.message_id)];
        if (out.caption && !caption)
          ids.push(...(await this.send(address, { kind: 'text', text: out.caption })).externalIds);
        return { externalIds: ids };
      }
      const externalIds: string[] = [];
      for (const [i, piece] of splitText(out.text, MAX_TEXT).entries()) {
        const sent = await api('sendMessage', {
          chat_id,
          text: piece,
          link_preview_options: { is_disabled: !out.preview },
          ...(i === 0 &&
            out.replyTo && {
              reply_parameters: { message_id: Number(out.replyTo), allow_sending_without_reply: true },
            }),
        });
        externalIds.push(String(sent.message_id));
      }
      return { externalIds };
    },
  };
}

/** One Telegram update as the core reads it; undefined for what we don't take (groups, edits, service messages). */
export function toInbound(update: Data): Inbound | undefined {
  const dedupe = String(update.update_id);
  const reaction = update.message_reaction;
  if (reaction) {
    if (reaction.chat?.type !== 'private') return undefined;
    return {
      kind: 'reaction',
      channel: TELEGRAM,
      address: String(reaction.chat.id),
      dedupe,
      at: reaction.date * 1000,
      target: String(reaction.message_id),
      emoji: (reaction.new_reaction ?? []).flatMap((r: Data) => (r.type === 'emoji' ? [String(r.emoji)] : [])),
    };
  }
  const m = update.message;
  if (!m || m.chat?.type !== 'private' || m.from?.is_bot) return undefined;
  const attachments = attachmentsOf(m);
  const text = String(m.text ?? m.caption ?? '');
  if (!text && !attachments.length) return undefined;
  const name = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ');
  const quoted = quotedOf(m);
  return {
    kind: 'text',
    channel: TELEGRAM,
    address: String(m.chat.id),
    dedupe,
    at: m.date * 1000,
    externalId: String(m.message_id),
    text,
    ...(attachments.length && { attachments }),
    ...(m.reply_to_message && { replyTo: String(m.reply_to_message.message_id) }),
    ...(quoted && { quoted }),
    ...(m.forward_origin && { forwarded: fromOrigin(m.forward_origin) }),
    sender: { ...(name && { name }), ...(m.from?.language_code && { language: String(m.from.language_code) }) },
  };
}

const nameOf = (who: Data | undefined) =>
  [who?.first_name, who?.last_name].filter(Boolean).join(' ') || String(who?.title ?? who?.username ?? '');

/**
 * What a reply quotes. Telegram sends the whole message replied to (`reply_to_message`), the stretch the user marked
 * in it (`quote`), and, for a message quoted from another chat, what it knows of that one (`external_reply`).
 */
function quotedOf(m: Data): Quoted | undefined {
  const part = typeof m.quote?.text === 'string' && m.quote.text ? { part: m.quote.text as string } : {};
  const media = (from: Data) => attachmentsOf(from).map(a => ({ kind: a.kind, ...(a.name && { name: a.name }) }));
  const r = m.reply_to_message;
  if (r) {
    const text = String(r.text ?? r.caption ?? '');
    const carried = media(r);
    return {
      // a private chat has two voices: the bot's and the user's
      by: r.from?.is_bot ? 'agent' : 'user',
      ...(text && { text }),
      ...part,
      ...(carried.length && { media: carried }),
    };
  }
  const e = m.external_reply;
  if (!e) return undefined;
  const carried = media(e);
  return { by: 'other', ...fromOrigin(e.origin ?? {}), ...part, ...(carried.length && { media: carried }) };
}

/** Who a message came from first (Telegram's MessageOrigin): a person, a hidden one's name, a group or a channel. */
function fromOrigin(o: Data): { name?: string } {
  const name = nameOf(o.sender_user) || String(o.sender_user_name ?? '') || nameOf(o.sender_chat) || nameOf(o.chat);
  return name ? { name } : {};
}

function attachmentsOf(m: Data): Attachment[] {
  const out: Attachment[] = [];
  // a photo comes in several sizes; the last is the largest
  const photo = Array.isArray(m.photo) ? m.photo.at(-1) : undefined;
  if (photo) out.push({ kind: 'image', ref: photo.file_id, size: photo.file_size });
  const add = (kind: Attachment['kind'], f: Data | undefined) => {
    if (!f) return;
    out.push({
      kind,
      ref: f.file_id,
      ...(f.mime_type && { mimeType: f.mime_type }),
      ...(f.file_name && { name: f.file_name }),
      ...(f.file_size && { size: f.file_size }),
      ...(f.duration && { durationS: f.duration }),
    });
  };
  add('video', m.video ?? m.video_note);
  add('voice', m.voice);
  add('audio', m.audio);
  add('file', m.document);
  return out;
}

/** Splits a long text at a paragraph, a line or a space, whichever comes last before the limit. */
export function splitText(text: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const cut = [head.lastIndexOf('\n\n'), head.lastIndexOf('\n'), head.lastIndexOf(' ')].find(i => i > max / 2) ?? max;
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
