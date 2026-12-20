// Upgrade the plaintext queue (0008) before 0009 drops it. A failed transfer stops the upgrade;
// deterministic file names let the next startup resume without losing a pending notification.
import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Computer } from '../computer.ts';
import { deliverNotice, type PhoneNotice } from '../connect/phone-notifications.ts';
import type { Db } from './db.ts';
import { inbox, users } from './schema.ts';

export async function migratePhoneNotices(db: Db, computers: Computer[]) {
  const [probe] = await db
    .select({ exists: sql<boolean>`to_regclass('phone_notices') is not null` })
    .from(sql`(values (1)) as probe(n)`);
  if (!probe?.exists) return;
  await db.transaction(async tx => {
    const transfer = async (userId: string, seat: number | null, key: string, notice: PhoneNotice, at: Date) => {
      try {
        await deliverNotice(seat === null ? undefined : computers[seat], key, notice, at);
      } catch {
        throw new Error(
          'Cannot move pending iPhone notifications to their assigned computer. Restore access and restart.',
        );
      }
      await tx
        .insert(inbox)
        .values({ id: 'inb_app_' + key, kind: 'app_notice', text: key, at, userId, tainted: true })
        .onConflictDoNothing();
    };
    const queued = await tx
      .select({
        userId: users.id,
        seat: users.seat,
        key: sql<string>`n.id`,
        at: sql<string>`n.received_at`,
        app: sql<string>`n.app`,
        title: sql<string>`n.title`,
        body: sql<string>`n.body`,
        timeSensitive: sql<boolean>`n.time_sensitive`,
      })
      .from(users)
      .innerJoin(sql`iphone_devices d`, sql`d.user_id = ${users.id}`)
      .innerJoin(sql`phone_notices n`, sql`n.device_id = d.device_id`)
      .where(sql`n.stage in ('new','digest')`);
    for (const row of queued) {
      await transfer(row.userId, row.seat, row.key, row, new Date(row.at));
      await tx.execute(sql`delete from phone_notices where id = ${row.key}`);
    }
    const pending = await tx
      .select({ item: inbox, seat: users.seat })
      .from(inbox)
      .innerJoin(users, eq(users.id, inbox.userId))
      .where(and(isNull(inbox.doneAt), sql`starts_with(${inbox.id}, 'inb_phone_notice_')`));
    for (const { item, seat } of pending) {
      // The old wake stored a single line of instructions followed by a JSON array.
      let batch: PhoneNotice[];
      try {
        batch = JSON.parse(item.text.slice(item.text.indexOf('\n') + 1));
        if (
          !Array.isArray(batch) ||
          !batch.every(n => typeof n?.app === 'string' && typeof n.title === 'string' && typeof n.body === 'string')
        )
          throw new Error();
      } catch {
        throw new Error('Unrecognized legacy notification format; upgrade stopped before deleting the original.');
      }
      for (const [n, notice] of batch.entries()) {
        const key = createHash('sha256')
          .update(item.id + '/' + n)
          .digest('hex');
        await transfer(item.userId, seat, key, { ...notice, timeSensitive: false }, item.at);
      }
      await tx.delete(inbox).where(eq(inbox.id, item.id));
    }
  });
}
