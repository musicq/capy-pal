/**
 * A mail as the agent reads it: one text file on its computer, a few header lines and then the body. And the other
 * way: what the agent wants sent, as the raw message Gmail takes.
 *
 * The files are made to be searched with `rg` and read with `cat`: nothing an agent needs a parser for.
 */
import type { GmailMessage, GmailPart } from './google.ts';

export interface MailAttachment {
  name: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

export interface Mail {
  id: string;
  threadId: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: Date;
  labels: string[];
  snippet: string;
  /** Message-ID and References, for a reply to land in the same thread */
  messageId: string;
  references: string;
  body: string;
  attachments: MailAttachment[];
}

const decode = (data: string | undefined) => (data ? Buffer.from(data, 'base64url').toString('utf8') : '');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** HTML as plain words: what a person would read, links kept as `text (url)`. Good enough to search and quote. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<a\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => {
      const words = text.replace(/<[^>]+>/g, '').trim();
      return !words || words === href || !/^https?:/i.test(href) ? words || href : `${words} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** What Gmail's `format=full` holds, flattened: the headers that matter, the text, and what is attached. */
export function readMail(m: GmailMessage): Mail {
  const header = (name: string) =>
    m.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value.trim() ?? '';
  let plain = '';
  let html = '';
  const attachments: MailAttachment[] = [];
  const walk = (part: GmailPart | undefined): void => {
    if (!part) return;
    if (part.filename && part.body?.attachmentId) {
      attachments.push({
        name: part.filename,
        mimeType: part.mimeType ?? 'application/octet-stream',
        size: part.body.size ?? 0,
        attachmentId: part.body.attachmentId,
      });
    } else if (part.mimeType === 'text/plain') plain += decode(part.body?.data);
    else if (part.mimeType === 'text/html') html += decode(part.body?.data);
    for (const p of part.parts ?? []) walk(p);
  };
  walk(m.payload);
  const sent = Number(m.internalDate);
  return {
    id: m.id,
    threadId: m.threadId,
    from: header('From'),
    to: header('To'),
    cc: header('Cc'),
    subject: header('Subject'),
    date: Number.isFinite(sent) && sent > 0 ? new Date(sent) : new Date(header('Date') || 0),
    labels: m.labelIds ?? [],
    snippet: m.snippet ?? '',
    messageId: header('Message-ID'),
    references: header('References'),
    body: (plain.trim() || htmlToText(html)).replace(/\r\n/g, '\n'),
    attachments,
  };
}

const sizeWords = (n: number) =>
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

/** The file: header lines, an empty line, the body. The labels are as they were when the mail was fetched. */
export function renderMail(mail: Mail): string {
  const lines = [
    `From: ${mail.from}`,
    `To: ${mail.to}`,
    mail.cc && `Cc: ${mail.cc}`,
    `Date: ${mail.date.toISOString()}`,
    `Subject: ${mail.subject}`,
    `Labels: ${mail.labels.join(', ')}`,
    `Gmail-Id: ${mail.id}`,
    `Thread-Id: ${mail.threadId}`,
    mail.attachments.length &&
      `Attachments: ${mail.attachments.map(a => `${a.name} (${sizeWords(a.size)})`).join('; ')}`,
  ];
  return `${lines.filter(Boolean).join('\n')}\n\n${mail.body}\n`;
}

/** A name a shell is at ease with: letters and digits of any script, the rest as `_`. */
export const safeName = (s: string, max: number) =>
  s
    .replace(/[^\p{L}\p{N}.-]+/gu, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, max);

/** Where a mail lies under the home directory: by month, then the time it came, its subject and its id. */
export function mailPath(mail: Pick<Mail, 'id' | 'date' | 'subject'>): string {
  const t = mail.date.toISOString();
  const stamp = `${t.slice(0, 10).replaceAll('-', '')}-${t.slice(11, 16).replace(':', '')}`;
  return `mail/${t.slice(0, 7)}/${stamp}-${safeName(mail.subject, 40) || 'no-subject'}-${mail.id}.txt`;
}

export const attachmentPath = (mail: Pick<Mail, 'id'>, name: string) =>
  `mail/attachments/${mail.id}-${safeName(name, 80) || 'file'}`;

/** A header value that isn't plain ASCII, the way mail carries it. */
const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
/** No line breaks in a header: what the agent wrote must not start a header of its own. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

export interface Outgoing {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  /** the mail this answers: the reply joins its thread */
  inReplyTo?: Pick<Mail, 'messageId' | 'references'>;
}

/** The message as Gmail's `messages.send` takes it: RFC 5322, base64url. Gmail fills in From and Date. */
export function rawMail(out: Outgoing): string {
  const refs = out.inReplyTo && [out.inReplyTo.references, out.inReplyTo.messageId].filter(Boolean).join(' ');
  const headers = [
    `To: ${oneLine(out.to)}`,
    out.cc && `Cc: ${oneLine(out.cc)}`,
    out.bcc && `Bcc: ${oneLine(out.bcc)}`,
    `Subject: ${word(oneLine(out.subject))}`,
    out.inReplyTo?.messageId && `In-Reply-To: ${oneLine(out.inReplyTo.messageId)}`,
    refs && `References: ${oneLine(refs)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(out.body.replace(/\r?\n/g, '\r\n'), 'utf8')
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n');
  return Buffer.from(`${headers.filter(Boolean).join('\r\n')}\r\n\r\n${body}`, 'utf8').toString('base64url');
}
