import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { PhoneSnapshot } from '../connect/iphone-data.ts';
import { changedSources, shortcutSnapshot, type ShortcutSettings } from '../connect/shortcut-data.ts';
import { deliverNotice, ignoreNotice, NoticeFormatError, readNotice } from '../connect/phone-notifications.ts';
import { sources } from '../connect/shortcut-data.ts';
import type { Computer } from '../computer.ts';
import type { Db } from './db.ts';
import { iphoneDevices as devices, iphoneWrites as writes, inbox, messages, users } from './schema.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('hex');
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export class PhoneError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const invalidDevice = () => new PhoneError(401, 'This device’s connection is no longer valid. Pair again.');
export type PhoneStore = ReturnType<typeof createPhoneStore>;

/**
 * Ordinary notifications wait for the next ten-minute mark and are looked at together: one model call for a
 * batch instead of one for each. A time-sensitive one is looked at as it comes.
 */
export const NOTICE_BATCH_MS = 10 * 60_000;

export function createPhoneStore(db: Db, computers: Computer[], options: { noticeBatchMs?: number } = {}) {
  const batchMs = options.noticeBatchMs ?? NOTICE_BATCH_MS;
  async function clearPendingNotices(tx: Tx, userId: string) {
    await tx
      .delete(inbox)
      .where(and(eq(inbox.userId, userId), isNull(inbox.doneAt), inArray(inbox.kind, ['app_notice', 'app_digest'])));
  }
  async function authenticated(tx: Tx, token: string) {
    const [device] = await tx
      .select()
      .from(devices)
      .where(eq(devices.tokenHash, digest(token)))
      .for('update');
    if (!device?.deviceId || !device.shortcut) throw invalidDevice();
    return { ...device, deviceId: device.deviceId, shortcut: device.shortcut };
  }
  return {
    async pairing(userId: string, now: Date) {
      const code = secret();
      const patch = { pairHash: digest(code), pairExpiresAt: new Date(+now + 600_000) };
      await db
        .insert(devices)
        .values({ userId, ...patch })
        .onConflictDoUpdate({ target: devices.userId, set: patch });
      return code;
    },
    async pair(code: string, now: Date, shortcut: ShortcutSettings) {
      const token = secret(),
        receipt = secret(),
        deviceId = randomUUID();
      await db.transaction(async tx => {
        const [device] = await tx
          .update(devices)
          .set({
            pairHash: null,
            pairExpiresAt: null,
            tokenHash: digest(token),
            receiptHash: digest(receipt),
            receivedAt: null,
            notificationAt: null,
            deviceId,
            shortcut,
            revision: 0,
            snapshot: null,
          })
          .where(and(eq(devices.pairHash, digest(code)), gt(devices.pairExpiresAt, now)))
          .returning({ userId: devices.userId });
        if (!device)
          throw new PhoneError(410, 'This pairing link has been used or has expired. Get a new link in your own chat.');
        await clearPendingNotices(tx, device.userId);
        await tx.delete(writes).where(eq(writes.userId, device.userId));
      });
      return { token, deviceId, receipt };
    },
    async receipt(key: string) {
      const [status] = await db
        .select({ receivedAt: devices.receivedAt, notificationAt: devices.notificationAt })
        .from(devices)
        .where(eq(devices.receiptHash, digest(key)));
      if (!status) throw new PhoneError(410, 'This pairing was replaced or disconnected. Connect again from the chat.');
      return status;
    },
    async forUser(userId: string) {
      const [row] = await db
        .select({
          deviceId: devices.deviceId,
          snapshot: devices.snapshot,
          shortcut: devices.shortcut,
          receivedAt: devices.receivedAt,
          notificationAt: devices.notificationAt,
        })
        .from(devices)
        .where(eq(devices.userId, userId));
      return row?.deviceId
        ? {
            deviceId: row.deviceId,
            snapshot: row.snapshot,
            shortcut: row.shortcut,
            receivedAt: row.receivedAt,
            notificationAt: row.notificationAt,
          }
        : undefined;
    },
    async uploadShortcut(token: string, body: Record<string, unknown>, now: Date) {
      return db.transaction(async tx => {
        const device = await authenticated(tx, token);
        if (body.kind === 'notification') {
          if (!device.shortcut.notifications) throw new PhoneError(403, 'App notifications are not turned on.');
          let notice;
          try {
            notice = readNotice(body, now);
          } catch (e) {
            if (e instanceof NoticeFormatError) throw new PhoneError(400, e.message);
            throw e;
          }
          if (!notice || notice === 'empty') return { accepted: false, ignored: true, empty: notice === 'empty' };
          await tx.update(devices).set({ notificationAt: now }).where(eq(devices.deviceId, device.deviceId));
          if (ignoreNotice(notice)) return { accepted: true };
          // A chat app can also be one of the selected sources. Its notification may preview our own reply.
          if (notice.body) {
            const recent = await tx
              .select({ text: messages.text })
              .from(messages)
              .where(
                and(
                  eq(messages.userId, device.userId),
                  eq(messages.direction, 'out'),
                  gt(messages.at, new Date(+now - 86400_000)),
                ),
              )
              .orderBy(desc(messages.seq))
              .limit(50);
            const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
            const preview = norm(notice.body)
              .replace(/(?:…|\.{3})$/, '')
              .trim();
            if (
              preview &&
              recent.some(
                m => norm(m.text).startsWith(preview) || (m.text.length >= 8 && preview.includes(norm(m.text))),
              )
            )
              return { accepted: true };
          }
          const { app, title } = notice;
          const idFor = (stamp: string) => digest(JSON.stringify([device.deviceId, app, stamp, title, notice.body]));
          const windowMs = 5 * 60_000;
          const bucket = Math.floor(+now / windowMs);
          const key = idFor(notice.date ?? 'received:' + bucket);
          if (!notice.date) {
            // A retry can cross a bucket boundary. The device row is locked for this upload.
            const [recent] = await tx
              .select({ id: inbox.id })
              .from(inbox)
              .where(
                and(
                  eq(inbox.id, 'inb_app_' + idFor('received:' + (bucket - 1))),
                  gt(inbox.at, new Date(+now - windowMs)),
                ),
              );
            if (recent) return { accepted: false };
          }
          // due at the next batch mark; the scheduler picks it up then
          const dueAt =
            notice.timeSensitive || batchMs <= 0 ? now : new Date((Math.floor(+now / batchMs) + 1) * batchMs);
          const rows = await tx
            .insert(inbox)
            .values({
              id: 'inb_app_' + key,
              kind: 'app_notice',
              text: key,
              userId: device.userId,
              tainted: true,
              at: dueAt,
            })
            .onConflictDoNothing()
            .returning({ id: inbox.id });
          if (!rows.length) return { accepted: false };
          const [owner] = await tx.select({ seat: users.seat }).from(users).where(eq(users.id, device.userId));
          try {
            await deliverNotice(owner?.seat == null ? undefined : computers[owner.seat], key, notice, now);
          } catch {
            throw new PhoneError(503, 'Your Capy computer can’t take notifications right now. Try again later.');
          }
          // only one looked at right away wakes the agent now
          return { accepted: true, userId: dueAt <= now ? device.userId : undefined };
        }
        if (body.kind === 'checkin' && device.shortcut.notifications && !sources.some(k => device.shortcut[k])) {
          await tx.update(devices).set({ receivedAt: now }).where(eq(devices.deviceId, device.deviceId));
          return { accepted: true };
        }
        if (body.kind !== undefined || !sources.some(k => device.shortcut[k]))
          throw new PhoneError(400, 'The kind of sync does not match the items chosen.');
        let snapshot: PhoneSnapshot;
        try {
          snapshot = shortcutSnapshot(body, device.shortcut);
        } catch {
          throw new PhoneError(400, 'The Shortcut’s summary is malformed or does not match what is shared.');
        }
        const at = Date.parse(snapshot.capturedAt),
          last = device.snapshot && Date.parse(device.snapshot.capturedAt);
        if (at > +now + 300000) throw new PhoneError(400, 'Check the phone’s time, then sync again.');
        if (last !== null && at <= last) return { accepted: false };
        const changed = changedSources(device.snapshot, snapshot);
        const revision = device.revision + 1;
        await tx.update(devices).set({ snapshot, revision, receivedAt: now }).where(eq(devices.userId, device.userId));
        if (!changed.length || !device.shortcut.notify) return { accepted: true };
        const labels = { calendar: 'calendar', reminders: 'reminders', health: 'health summary' };
        await tx.insert(inbox).values({
          id: 'inb_phone_' + device.deviceId + '_' + revision,
          userId: device.userId,
          kind: 'wakeup',
          tainted: true,
          text:
            'The user’s own iPhone Shortcut has synced. What changed: ' +
            changed.map(k => labels[k]).join(', ') +
            '. Look at the latest summary with the phone tools if needed. Only tell the user unasked when it is useful to them.',
        });
        return { accepted: true, userId: device.userId };
      });
    },
    async disconnect(userId: string, deviceId: string) {
      return db.transaction(async tx => {
        const rows = await tx
          .delete(devices)
          .where(and(eq(devices.userId, userId), eq(devices.deviceId, deviceId)))
          .returning({ id: devices.userId });
        if (!rows.length) return false;
        await clearPendingNotices(tx, userId);
        return true;
      });
    },
  };
}
