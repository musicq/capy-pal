import { isObject } from './iphone-data.ts';
import type { Computer } from '../computer.ts';

export interface PhoneNotice {
  date?: string;
  app: string;
  title: string;
  body: string;
  timeSensitive: boolean;
}

export class NoticeFormatError extends Error {}

function optionalText(value: unknown, label: string, max: number) {
  if (value == null || (Array.isArray(value) && value.length === 0)) return '';
  if (typeof value !== 'string') throw new NoticeFormatError(`The notification's ${label} is not text.`);
  if (value.length > max) throw new NoticeFormatError(`The notification's ${label} is too long.`);
  return value.trim();
}

// Only interpret an instant when the phone supplies its offset or a Unix timestamp.
// An unzoned date formatted on an iPhone must never be interpreted in the server's timezone.
function notificationDate(value: unknown, now: Date) {
  const date = typeof value === 'number' ? String(value) : optionalText(value, 'date', 160);
  if (!date) return undefined;
  let at: number;
  if (/^\d{10}(?:\.\d+)?$/.test(date)) at = Number(date) * 1000;
  else if (/^\d{13}$/.test(date)) at = Number(date);
  else if (/^\d{4}-\d{2}-\d{2}[T ]/i.test(date) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(date)) at = Date.parse(date);
  else return 'local:' + date;
  if (!Number.isFinite(at)) throw new NoticeFormatError('The notification date is invalid.');
  if (at > +now + 300_000)
    throw new NoticeFormatError(
      'The notification date is more than five minutes ahead of the server. Check the phone’s date and time.',
    );
  if (at < +now - 86400_000)
    throw new NoticeFormatError('This notification is more than a day old. Test with a new one.');
  return new Date(at).toISOString();
}

export function readNotice(input: Record<string, unknown>, now: Date) {
  const source = isObject(input.app) ? (input.app.BundleIdentifier ?? input.app.Name) : input.app;
  const app = optionalText(source, 'source app', 256);
  if (app.toLowerCase() === 'com.apple.shortcuts') return;
  const title = optionalText(input.title, 'title', 2048);
  // An installed shortcut displays a local notification on HTTP errors. Do not reprocess that alert. 'Capy 同步失败'
  // ("Capy sync failed") must match WFNotificationActionTitle in iphone/shortcut/build.py and the signed .shortcut
  // files; change them together, and only once the templates are rebuilt and re-signed.
  if (title === 'Capy 同步失败') return;
  const body = optionalText(input.body, 'body', 16384);
  if ((!title || title === 'Capy-Sync') && /^Capy 同步失败(?:\s|$)/.test(body)) return;
  // Nothing to read: a hidden preview, or the shortcut run by hand, which on a real phone still takes the
  // notification path. The phone is told, so that such a run goes on to its full sync.
  if (!title && !body) return 'empty' as const;
  const date = notificationDate(input.date, now);
  const timeSensitive =
    input.timeSensitive === true ||
    input.timeSensitive === 1 ||
    /^(1|yes|true)$/i.test(typeof input.timeSensitive === 'string' ? input.timeSensitive : '');
  return { date, app, title, body, timeSensitive };
}

/** One-time codes are never forwarded. The Chinese keywords match codes sent to Chinese-language phones. */
export function ignoreNotice(n: PhoneNotice): boolean {
  const words = n.title + '\n' + n.body;
  return (
    /验证码|校验码|动态口令|一次性密码|one.time (?:pass|code)|verification code|security code|authentication code|\bOTP\b/i.test(
      words,
    ) ||
    /(?:登录|登入|登入密碼|sign.?in|log.?in|passcode|\bcode\b)[\s\S]{0,55}\d{4,8}\b|\b\d{4,8}[\s\S]{0,55}(?:登录|sign.?in|\bcode\b)/i.test(
      words,
    )
  );
}

export function noticePath(key: string) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid notification file reference');
  return 'app-notifications/' + key + '.json';
}

export async function deliverNotice(
  computer: Computer | undefined,
  key: string,
  notice: PhoneNotice,
  receivedAt: Date,
) {
  if (!computer) throw new Error('No assigned computer');
  const file = {
    app: notice.app,
    title: notice.title.slice(0, 240),
    body: notice.body.slice(0, 1000),
    timeSensitive: notice.timeSensitive,
    date: notice.date,
    receivedAt: receivedAt.toISOString(),
  };
  await computer.put(noticePath(key), Buffer.from(JSON.stringify(file)), AbortSignal.timeout(5000));
}
