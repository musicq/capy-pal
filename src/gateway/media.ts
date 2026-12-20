/**
 * What the user sends besides text, brought in (DESIGN.md §7). Every attachment is downloaded once and put on the
 * agent's computer, under ~/inbox, where the agent can work on it; then, by kind:
 * - a picture is shown to the model as it is (resized);
 * - a voice note or an audio file is turned into words, on the computer (bin/transcribe);
 * - a video becomes one picture of its frames in a grid, each stamped with its time (bin/video-sheet), and the words
 *   spoken in it;
 * - any other file is only put there: the agent opens it with its shell.
 *
 * The message's text grows a note per attachment saying what it is and where it lies. Without a computer, pictures are
 * still shown; nothing else can be opened.
 */
import { posix } from 'node:path';
import type { Channel, Image, MediaKind } from '../channel.ts';
import type { Computer } from '../computer.ts';
import { sh } from '../lib/shell.ts';
import type { Message } from '../store/index.ts';
import type { StoredAttachment } from '../store/schema.ts';

/** a picture larger than this isn't shown without a computer to shrink it */
const MAX_RAW_IMAGE = 5 * 1024 * 1024;
/**
 * How long a recording may take to turn into words. Measured on a desktop CPU with the `small` model: a third of the
 * recording's length and a few seconds to start (DESIGN.md §7). Twice that, so a slower machine still makes it; past
 * the cap the user would be waiting too long for an answer anyway.
 */
const TRANSCRIBE_MIN_MS = 180_000;
const TRANSCRIBE_MAX_MS = 900_000;
export const transcribeTimeoutMs = (seconds?: number) =>
  Math.min(TRANSCRIBE_MAX_MS, Math.max(TRANSCRIBE_MIN_MS, ((seconds ?? 0) * 0.7 + 60) * 1000));
const SHEET_TIMEOUT_MS = 90_000;
/** how much of what was said in a recording goes into the message; the whole of it stays a command away */
const MAX_TRANSCRIPT = 6_000;

export const WORDS: Record<MediaKind, string> = {
  image: 'an image',
  video: 'a video',
  audio: 'an audio clip',
  voice: 'a voice message',
  file: 'a file',
};
const DEFAULT_EXT: Record<MediaKind, string> = { image: '.jpg', video: '.mp4', audio: '.mp3', voice: '.ogg', file: '' };
const RAW_IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface BroughtIn {
  /** the message's text with a note for each attachment */
  text: string;
  attachments: StoredAttachment[];
}

export interface Media {
  /** Brings in whatever of a message's attachments isn't yet. Nothing to do: undefined. */
  bringIn(channel: Channel, message: Message): Promise<BroughtIn | undefined>;
  /** The pictures the model is shown for a message: its images, and its videos' frames. */
  images(channel: Channel, attachments: StoredAttachment[]): Promise<Image[]>;
}

/** `[0:03] words` lines as plain speech: a short voice note reads like something said, not like a transcript. */
function spoken(lines: string[]): string {
  return lines.map(l => l.replace(/^\[\d+:\d\d\]\s*/, '')).join(' ');
}

const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n)}…(there is more; run transcribe again for all of it)` : s;
const sizeWords = (n: number) =>
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

export function createMedia(computer: Computer | undefined, log: (line: string, detail?: unknown) => void): Media {
  /** The words in a recording: the header's facts and the lines, or why there are none. */
  async function transcribe(
    path: string,
    length?: number,
  ): Promise<{ lines: string[]; seconds?: number } | { failed: string }> {
    const r = await computer!.exec(`transcribe ${sh(path)}`, { timeoutMs: transcribeTimeoutMs(length) });
    if (r.exitCode !== 0)
      return { failed: r.timedOut ? 'was too long to transcribe in full' : 'could not be transcribed' };
    const out = r.output.split('\n').map(l => l.trim());
    const seconds = Number(/duration=([\d.]+)/.exec(out.find(l => l.startsWith('#')) ?? '')?.[1]);
    return {
      lines: out.filter(l => l.startsWith('[')),
      ...(Number.isFinite(seconds) && { seconds: Math.round(seconds) }),
    };
  }

  /** How long a recording runs, when the chat app didn't say. */
  async function lengthOf(path: string): Promise<number | undefined> {
    const r = await computer!.exec(`ffprobe -v error -show_entries format=duration -of csv=p=0 ${sh(path)}`);
    const seconds = Number(r.output.trim());
    return r.exitCode === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  }

  async function one(
    channel: Channel,
    a: StoredAttachment,
    at: Date,
    n: number,
  ): Promise<{ a: StoredAttachment; note: string }> {
    const what = WORDS[a.kind];
    if (!computer) {
      return a.kind === 'image'
        ? { a, note: `[The user sent ${what}]` }
        : {
            a: { ...a, error: 'no computer' },
            note: `[The user sent ${what}${a.name ? ` (${a.name})` : ''}, but you have no computer to open it on. Tell them so.]`,
          };
    }
    let bytes: Uint8Array;
    let fetchedName: string | undefined;
    try {
      ({ bytes, name: fetchedName } = await channel.fetch!(a.ref));
    } catch (e) {
      log('attachment not downloaded', { kind: a.kind, error: String(e) });
      return {
        a: { ...a, error: 'download' },
        note: `[The user sent ${what}, but it could not be downloaded. Ask them to send it again.]`,
      };
    }
    // a name of our own making: the time it came, and the file's own name cleaned of anything a shell would mind
    const given = a.name ?? fetchedName ?? '';
    const ext = (posix.extname(given) || DEFAULT_EXT[a.kind]).toLowerCase().replace(/[^.a-z0-9]/g, '');
    const stem =
      posix
        .basename(given, posix.extname(given))
        .replace(/[^\p{L}\p{N}._-]+/gu, '_')
        .slice(0, 60) || a.kind;
    const stamp = at.toISOString().replace(/[-:]/g, '').slice(0, 15);
    const path = `inbox/${stamp}-${n}-${stem}${ext}`;
    try {
      await computer.put(path, bytes);
    } catch (e) {
      log('attachment not stored', { path, error: String(e) });
      return {
        a: { ...a, error: 'store' },
        note: `[The user sent ${what}, but it could not be put on your computer, so it can't be opened right now]`,
      };
    }
    const stored: StoredAttachment = { ...a, path, size: a.size ?? bytes.length };
    const where = `~/${path}`;

    if (a.kind === 'image') {
      const view = `inbox/.view/${stamp}-${n}.jpg`;
      const r = await computer.exec(`to-jpeg ${sh(path)} ${sh(view)}`, { timeoutMs: 30_000 });
      return r.exitCode === 0
        ? {
            a: { ...stored, view },
            note: `[The user sent ${what}, which you can see directly. The original is at ${where}]`,
          }
        : { a: stored, note: `[The user sent ${what}, kept at ${where}, but you can't view this format]` };
    }

    if (a.kind === 'voice' || a.kind === 'audio') {
      const t = await transcribe(path, a.durationS ?? (await lengthOf(path)));
      if ('failed' in t)
        return { a: stored, note: `[The user sent ${what}, which ${t.failed}. The original file is at ${where}]` };
      const length = t.seconds === undefined ? '' : `, ${t.seconds} seconds`;
      if (!t.lines.length)
        return {
          a: stored,
          note: `[The user sent ${what}${length}; no speech was heard in it. The original file is at ${where}]`,
        };
      return a.kind === 'voice'
        ? {
            a: stored,
            note: `[Voice message${length}, transcribed; a word here and there may be wrong] ${clip(spoken(t.lines), MAX_TRANSCRIPT)}`,
          }
        : {
            a: stored,
            note: `[The user sent ${what}${length}; the original file is at ${where}. What is said in it (transcribed, may have errors):\n${clip(t.lines.join('\n'), MAX_TRANSCRIPT)}]`,
          };
    }

    if (a.kind === 'video') {
      const view = `inbox/.view/${stamp}-${n}.jpg`;
      const r = await computer.exec(`video-sheet ${sh(path)} ${sh(view)}`, { timeoutMs: SHEET_TIMEOUT_MS });
      if (r.exitCode !== 0)
        return { a: stored, note: `[The user sent ${what}, kept at ${where}, but it could not be opened]` };
      const fact = (k: string) => new RegExp(`${k}=(\\S+)`).exec(r.output)?.[1];
      const t = fact('audio') === 'yes' ? await transcribe(path, Number(fact('duration')) || undefined) : undefined;
      const said = !t
        ? 'The video has no sound.'
        : 'failed' in t
          ? `The sound in it ${t.failed}.`
          : t.lines.length
            ? `What is said in it (transcribed, may have errors):\n${clip(t.lines.join('\n'), MAX_TRANSCRIPT)}`
            : 'No speech was heard in it.';
      return {
        a: { ...stored, view },
        note: `[The user sent ${what}, ${fact('duration')} seconds; the original file is at ${where}. What you see is a contact sheet of its frames: ${fact('frames')} frames in time order, left to right and top to bottom, each with its time in the top-left corner, ${fact('every')} seconds apart. ${said}]`,
      };
    }

    return {
      a: stored,
      note: `[The user sent ${what} “${given || posix.basename(path)}” (${sizeWords(bytes.length)}), kept at ${where}; open it with shell]`,
    };
  }

  return {
    async bringIn(channel, message) {
      const all = message.attachments ?? [];
      // brought in before (a turn that was cut off and runs again): the text already says so
      if (!all.length || all.every(a => a.path || a.error || (!computer && a.kind === 'image'))) return undefined;
      if (!channel.fetch) return undefined;
      const done = [];
      for (const [i, a] of all.entries()) done.push(await one(channel, a, message.at, i + 1));
      // the notes replace the placeholder the message was stored with
      const own = message.text.split('\n').filter(l => !l.startsWith(PENDING_MARK));
      return { text: [...own, ...done.map(d => d.note)].filter(Boolean).join('\n'), attachments: done.map(d => d.a) };
    },

    async images(channel, attachments) {
      const out: Image[] = [];
      for (const a of attachments) {
        try {
          if (computer && a.view) {
            out.push({ data: Buffer.from(await computer.get(a.view)).toString('base64'), mimeType: 'image/jpeg' });
          } else if (!computer && a.kind === 'image' && channel.fetch) {
            const { bytes, name } = await channel.fetch(a.ref);
            const type = RAW_IMAGE_TYPES[posix.extname(name ?? a.name ?? '.jpg').toLowerCase()];
            if (type && bytes.length <= MAX_RAW_IMAGE)
              out.push({ data: Buffer.from(bytes).toString('base64'), mimeType: type });
          }
        } catch (e) {
          log('picture not loaded', { error: String(e) });
        }
      }
      return out;
    },
  };
}

/** How a message's attachments read until they are brought in: one line each, replaced by the real notes. */
export const PENDING_MARK = '[Attachment: ';
export function pendingNotes(attachments: { kind: MediaKind; name?: string }[] | undefined): string[] {
  return (attachments ?? []).map(a => `${PENDING_MARK}${WORDS[a.kind]}${a.name ? `, ${a.name}` : ''}]`);
}

/** Whether a message's attachments hold something the user may not have written: anything but their own voice. */
export const passedOn = (attachments: { kind: MediaKind }[] | null | undefined) =>
  (attachments ?? []).some(a => a.kind !== 'voice');
