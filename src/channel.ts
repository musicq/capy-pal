/**
 * The contract between the core and a chat app (DESIGN.md §3). An adapter turns the app's updates into `Inbound` and
 * carries `Outbound` back; it knows nothing about users, turns or the model, and the core knows nothing about the app.
 *
 * The vocabulary is kept to what every chat app has: text, a reaction on a message, media, and "typing". No buttons,
 * cards or menus: anything the user has to decide is asked in words and answered in words or with a reaction.
 */

export type MediaKind = 'image' | 'video' | 'audio' | 'voice' | 'file';

/** Something the user sent besides text. `ref` is the app's handle to the bytes, fetched only when needed. */
export interface Attachment {
  kind: MediaKind;
  ref: string;
  mimeType?: string;
  name?: string;
  size?: number;
  durationS?: number;
}

/** What the app told us about who wrote; only used when a user is first seen. */
export interface Sender {
  name?: string;
  /** BCP 47, as the app reports it ("zh-hans", "en") */
  language?: string;
}

/**
 * The message a reply points at, as the app handed it over with the reply: without it "that one" means nothing to
 * whoever reads the reply.
 */
export interface Quoted {
  /** who wrote it: us, the user themselves, or someone else (a message quoted from another chat) */
  by: 'agent' | 'user' | 'other';
  /** `other`: who or where, as the app names them */
  name?: string;
  /** its text, or the caption of its picture or file */
  text?: string;
  /** the user marked only this stretch of it */
  part?: string;
  /** what it carried besides text */
  media?: { kind: MediaKind; name?: string }[];
}

interface InboundBase {
  /** where it came from: the adapter's id and the conversation in it (for Telegram, the private chat's id) */
  channel: string;
  address: string;
  /** unique per update within the channel: the same update delivered twice is handled once */
  dedupe: string;
  /** epoch ms */
  at: number;
  sender?: Sender;
}

export type Inbound =
  | (InboundBase & {
      kind: 'text';
      /** the app's id of this message, so a later reply or reaction can point at it */
      externalId: string;
      text: string;
      attachments?: Attachment[];
      /** the app's id of the message this one replies to */
      replyTo?: string;
      /** that message itself, when the app sends it along */
      quoted?: Quoted;
      /** the user passed on a message someone else wrote: its words aren't theirs. `name` is who wrote it, if known */
      forwarded?: { name?: string };
    })
  | (InboundBase & {
      kind: 'reaction';
      /** the app's id of the message reacted to */
      target: string;
      /** the user's reactions on it now; empty when they took theirs back */
      emoji: string[];
    });

/** A picture as a model takes it: base64 and its type. */
export interface Image {
  data: string;
  mimeType: string;
}

/** The bytes behind an attachment's `ref`. */
export interface Fetched {
  bytes: Uint8Array;
  mimeType?: string;
  name?: string;
}

/** Something to send that isn't text. The adapter picks how its app carries each kind. */
export interface OutboundMedia {
  kind: MediaKind;
  bytes: Uint8Array;
  name: string;
  mimeType?: string;
}

export type Outbound =
  | { kind: 'text'; text: string; replyTo?: string; preview?: boolean }
  | { kind: 'media'; media: OutboundMedia; caption?: string }
  /** `emoji: null` takes our reaction back */
  | { kind: 'reaction'; target: string; emoji: string | null }
  | { kind: 'typing' };

/** What the app can show. The core asks before using something optional, and words always work. */
export interface Capabilities {
  /** we can react to the user's message, and we hear about theirs on ours; and with which emoji */
  reactions: Reactions;
  typing: boolean;
  /** it carries pictures, video, audio and files both ways */
  media: boolean;
  /** the longest text in one message; the adapter splits longer ones */
  maxText: number;
}

/**
 * Which reactions an app shows: none, any emoji, or only the ones it lists (a Telegram bot has a fixed set). The agent
 * is told the app's own list and picks from it; the core names no emoji of its own.
 */
export type Reactions = false | 'any' | readonly string[];

/** an emoji without what doesn't change its meaning: the variation selector, a skin tone */
const bare = (emoji: string) =>
  [...emoji.trim()]
    .filter(c => {
      const code = c.codePointAt(0)!;
      return code !== 0xfe0f && (code < 0x1f3fb || code > 0x1f3ff);
    })
    .join('');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The app's own spelling of an emoji it can show as a reaction; undefined when it can't show that one. */
export function reactionOn(reactions: Reactions, emoji: string): string | undefined {
  if (!reactions) return undefined;
  const wanted = bare(emoji);
  if (reactions !== 'any') return reactions.find(r => bare(r) === wanted);
  const one = [...graphemes.segment(wanted)].length === 1 && /\p{Extended_Pictographic}/u.test(wanted);
  return one ? emoji.trim() : undefined;
}

export interface Channel {
  readonly id: string;
  readonly capabilities: Capabilities;
  /**
   * A link that opens a chat with us in this app and sends `code` as the first thing said, when the app has such
   * links. Without one, the invited person sends the code themself.
   */
  invite?(code: string): Promise<string | undefined>;
  /**
   * Start receiving. `receive` resolves once the update is stored, and only then may the adapter acknowledge it to the
   * app; it may be called again with an update already seen. Resolves when `signal` aborts.
   */
  start(receive: (m: Inbound) => Promise<void>, signal: AbortSignal): Promise<void>;
  /** The app's ids of what was sent: one per message, so a text split in two gives two. None for typing. */
  send(address: string, out: Outbound): Promise<{ externalIds: string[] }>;
  /** Downloads what an attachment's `ref` points at. Present when `capabilities.media`. */
  fetch?(ref: string): Promise<Fetched>;
}
