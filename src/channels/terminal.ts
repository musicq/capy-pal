/**
 * The terminal as a chat app, for trying the agent without one: the same gateway, inbox and thread as Telegram.
 * A line is a message; `/react 👍` reacts to the agent's last message (how an ask is approved without words);
 * `/file <path> [words]` sends a file from this machine, as a chat app would send a photo, a voice note or a video;
 * `/quote [n] <words>` replies to the agent's last message (or its n-th from the end), as a chat app's reply does.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { styleText } from 'node:util';
import type { Channel, Inbound, MediaKind } from '../channel.ts';

export const TERMINAL = 'terminal';
export const TERMINAL_ADDRESS = 'local';

const KINDS: Record<string, MediaKind> = {
  '.jpg': 'image',
  '.jpeg': 'image',
  '.png': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.ogg': 'voice',
  '.oga': 'voice',
  '.mp3': 'audio',
  '.m4a': 'audio',
  '.wav': 'audio',
};

export interface TerminalOptions {
  /** where files the agent sends are written */
  outDir?: string;
}

export function createTerminal(options: TerminalOptions = {}): Channel {
  let n = 0;
  let lastOut: string | undefined;
  /** what the agent said, oldest first: what `/quote` can point at */
  const said: { id: string; text: string }[] = [];
  const outDir = options.outDir ?? './data/out';
  const dim = (s: string) => process.stdout.write(styleText('dim', s));

  return {
    id: TERMINAL,
    capabilities: { reactions: 'any', typing: false, media: true, maxText: 100_000 },

    async start(receive, signal) {
      const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
      signal.addEventListener('abort', () => rl.close(), { once: true });
      dim(
        "Type to send a message. /react 👍 to react, /file <path> [caption] to send a file, /quote [nth from last] <words> to quote one of Capy's messages, /exit to quit.\n",
      );
      const base = { channel: TERMINAL, address: TERMINAL_ADDRESS };
      for await (const raw of rl) {
        const line = raw.trim();
        if (!line) continue;
        if (line === '/exit') break;
        const id = `${Date.now()}-${++n}`;
        let inbound: Inbound;
        if (line.startsWith('/react')) {
          const emoji = line.slice('/react'.length).trim() || '👍';
          if (!lastOut) {
            dim('No message to react to yet\n');
            continue;
          }
          inbound = { ...base, kind: 'reaction', dedupe: id, at: Date.now(), target: lastOut, emoji: [emoji] };
        } else if (line.startsWith('/file ')) {
          const [path = '', ...words] = line.slice('/file '.length).trim().split(/\s+/);
          const full = resolve(path);
          const kind = KINDS[extname(full).toLowerCase()] ?? 'file';
          inbound = {
            ...base,
            kind: 'text',
            dedupe: id,
            at: Date.now(),
            externalId: id,
            text: words.join(' '),
            attachments: [{ kind, ref: full, name: basename(full) }],
          };
        } else if (line.startsWith('/quote ')) {
          const [first = '', ...rest] = line.slice('/quote '.length).trim().split(/\s+/);
          const back = /^\d+$/.test(first) ? Number(first) : 1;
          const target = said.at(-back);
          if (!target) {
            dim('No such message to quote\n');
            continue;
          }
          inbound = {
            ...base,
            kind: 'text',
            dedupe: id,
            at: Date.now(),
            externalId: id,
            text: (/^\d+$/.test(first) ? rest : [first, ...rest]).join(' '),
            replyTo: target.id,
            quoted: { by: 'agent', text: target.text },
          };
        } else {
          inbound = { ...base, kind: 'text', dedupe: id, at: Date.now(), externalId: id, text: line };
        }
        await receive(inbound);
      }
      rl.close();
    },

    async fetch(ref) {
      return { bytes: new Uint8Array(await readFile(ref)), name: basename(ref) };
    },

    async send(_address, out) {
      if (out.kind === 'typing') return { externalIds: [] };
      if (out.kind === 'reaction') {
        dim(`[${out.emoji ?? 'reaction removed'}]\n`);
        return { externalIds: [] };
      }
      lastOut = `out-${++n}`;
      if (out.kind === 'media') {
        await mkdir(outDir, { recursive: true });
        const saved = join(outDir, out.media.name);
        await writeFile(saved, out.media.bytes);
        process.stdout.write(
          `${styleText('cyan', 'Capy: ')}[sent ${out.media.kind}: ${saved}]${out.caption ? ` ${out.caption}` : ''}\n`,
        );
        return { externalIds: [lastOut] };
      }
      said.push({ id: lastOut, text: out.text });
      process.stdout.write(`${styleText('cyan', 'Capy: ')}${out.text}\n`);
      return { externalIds: [lastOut] };
    },
  };
}
