/** The core's queries. Everything that touches a table goes through here. */
import { createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import type { Attachment, Sender } from '../channel.ts';
import type { ModelUsage } from '../agent/llm.ts';
import type { ToolResult } from '../agent/tools.ts';
import type { Db } from './db.ts';
import {
  actions,
  connections,
  identities,
  inbox,
  invites,
  links,
  memories,
  messages,
  summaries,
  threads,
  toolCalls,
  turns,
  updates,
  users,
  wakeups,
  type ActionStatus,
  type InboxKind,
  type StoredAttachment,
} from './schema.ts';

export type User = typeof users.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type InboxItem = typeof inbox.$inferSelect;
export type Memory = typeof memories.$inferSelect;
export type Thread = typeof threads.$inferSelect;
export type Summary = typeof summaries.$inferSelect;

/** How something the agent said unasked landed: answered, reacted to, still too fresh to tell, or let go. */
export type Landing = { at: Date; text: string } & (
  | { outcome: 'replied' | 'pending' | 'ignored' }
  | { outcome: 'reacted'; reaction: string }
);

/** a word from the user this long after what the agent said unasked still counts as an answer to it */
export const ANSWER_MS = 86_400_000;
export type Wakeup = typeof wakeups.$inferSelect;
export type Action = typeof actions.$inferSelect;
export type Connection = typeof connections.$inferSelect;
export type Link = typeof links.$inferSelect;

/** Short enough for the model to copy without slips, long enough not to collide: `rem_k3f9x2ab`. */
export const newId = (prefix: string) =>
  `${prefix}_${randomBytes(6).toString('base64url').toLowerCase().replace(/[-_]/g, 'x')}`;

export type Store = ReturnType<typeof createStore>;

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function newUser(tx: Tx, channel: string, address: string, sender: Sender, seats: number): Promise<User> {
  const others = await tx.select({ seat: users.seat }).from(users);
  const [user] = await tx
    .insert(users)
    .values({
      id: newId('usr'),
      name: sender.name ?? null,
      language: sender.language ?? null,
      owner: others.length === 0,
      seat: freeSeat(others, seats) ?? null,
    })
    .returning();
  await tx.insert(identities).values({ id: newId('idn'), userId: user!.id, channel, address });
  return user!;
}

/** The lowest of `seats` computers nobody has. */
function freeSeat(people: { seat: number | null }[], seats: number): number | undefined {
  const taken = new Set(people.map(u => u.seat));
  for (let seat = 0; seat < seats; seat++) if (!taken.has(seat)) return seat;
  return undefined;
}

export function createStore(db: Db) {
  return {
    ...queries(db),
    /** Runs `fn` with queries whose every write lands together with the others, or none does. */
    async atomically<T>(fn: (store: Queries) => Promise<T>): Promise<T> {
      return db.transaction(tx => fn(queries(tx)));
    },
  };
}

type Queries = ReturnType<typeof queries>;

function queries(db: Db) {
  return {
    // ── who ────────────────────────────────────────────────────────────────────────────────────────────────
    async userAt(channel: string, address: string): Promise<User | undefined> {
      const [row] = await db
        .select({ user: users })
        .from(identities)
        .innerJoin(users, eq(users.id, identities.userId))
        .where(and(eq(identities.channel, channel), eq(identities.address, address)));
      return row?.user;
    },

    /**
     * A new user, known by this one chat app so far. The first one in owns the deployment. Each gets a computer of
     * their own while there are any left of the `seats` configured.
     */
    async signUp(channel: string, address: string, sender: Sender = {}, seats = 0): Promise<User> {
      return db.transaction(tx => newUser(tx, channel, address, sender, seats));
    },

    /**
     * Someone came with an invitation: they become a user and the invitation is spent, both or neither. Undefined
     * when the code isn't one that can still be used.
     */
    async join(
      code: string,
      now: Date,
      channel: string,
      address: string,
      sender: Sender = {},
      seats = 0,
    ): Promise<{ user: User; invitedBy: string } | undefined> {
      return db.transaction(async tx => {
        const [invite] = await tx
          .update(invites)
          .set({ usedAt: now })
          .where(and(eq(invites.code, code), isNull(invites.usedAt), gt(invites.expiresAt, now)))
          .returning();
        if (!invite) return undefined;
        const user = await newUser(tx, channel, address, sender, seats);
        await tx.update(invites).set({ usedBy: user.id }).where(eq(invites.code, code));
        return { user, invitedBy: invite.createdBy };
      });
    },

    /**
     * Puts right what an older database or a changed configuration left: the earliest user owns the deployment when
     * nobody does, and whoever has no computer gets one while there are any, in the order they came.
     */
    async settle(seats: number): Promise<{ users: number; withComputer: number; owner?: string }> {
      return db.transaction(async tx => {
        const all = await tx.select().from(users).orderBy(asc(users.createdAt));
        if (all.length && !all.some(u => u.owner)) {
          await tx.update(users).set({ owner: true }).where(eq(users.id, all[0]!.id));
          all[0]!.owner = true;
        }
        for (const u of all) {
          if (u.seat !== null) continue;
          const seat = freeSeat(all, seats);
          if (seat === undefined) break;
          await tx.update(users).set({ seat }).where(eq(users.id, u.id));
          u.seat = seat;
        }
        return {
          users: all.length,
          withComputer: all.filter(u => u.seat !== null).length,
          owner: all.find(u => u.owner)?.id,
        };
      });
    },

    async owner(): Promise<User | undefined> {
      const [user] = await db.select().from(users).where(eq(users.owner, true)).limit(1);
      return user;
    },

    /** How many users have a computer of their own. */
    async seated(): Promise<number> {
      return (await db.select({ id: users.id }).from(users).where(isNotNull(users.seat))).length;
    },

    /**
     * Makes room for one more invitation among `free` computers: an invitation nobody used must not keep a new one
     * out, so the oldest open ones are voided until fewer than `free` are left. Returns how many were voided.
     */
    async makeRoomForInvite(free: number, now: Date): Promise<number> {
      const open = await db
        .select({ code: invites.code })
        .from(invites)
        .where(and(isNull(invites.usedAt), gt(invites.expiresAt, now)))
        .orderBy(asc(invites.createdAt));
      const giveWay = open.slice(0, Math.max(0, open.length - (free - 1))).map(i => i.code);
      if (giveWay.length) await db.update(invites).set({ expiresAt: now }).where(inArray(invites.code, giveWay));
      return giveWay.length;
    },

    async addInvite(invite: { createdBy: string; expiresAt: Date }): Promise<string> {
      const code = randomBytes(9).toString('hex');
      await db.insert(invites).values({ code, ...invite });
      return code;
    },

    /** Whether anyone has been let in yet: until then the deployment has no owner. */
    async hasUsers(): Promise<boolean> {
      return (await db.select({ id: users.id }).from(users).limit(1)).length > 0;
    },

    async user(id: string): Promise<User | undefined> {
      const [user] = await db.select().from(users).where(eq(users.id, id));
      return user;
    },

    async updateUser(
      id: string,
      patch: Partial<Pick<User, 'name' | 'timezone' | 'language' | 'explore'>>,
    ): Promise<void> {
      await db.update(users).set(patch).where(eq(users.id, id));
    },

    /** Where the user last wrote from: replies and anything the agent starts by itself go there. */
    async whereToReach(userId: string): Promise<{ channel: string; address: string } | undefined> {
      const [row] = await db
        .select({ channel: identities.channel, address: identities.address })
        .from(identities)
        .where(eq(identities.userId, userId))
        .orderBy(sql`${identities.lastInboundAt} desc nulls last`, desc(identities.createdAt))
        .limit(1);
      return row;
    },

    // ── the thread ─────────────────────────────────────────────────────────────────────────────────────────
    /** Whether this update was already taken in. Only looks: `firstTime` marks it, with what it brought. */
    async seen(channel: string, dedupe: string): Promise<boolean> {
      const [row] = await db
        .select({ dedupe: updates.dedupe })
        .from(updates)
        .where(and(eq(updates.channel, channel), eq(updates.dedupe, dedupe)));
      return !!row;
    },

    /**
     * Marks this update taken in; false when it already was. Write it in one transaction with what the update brought
     * (`atomically`): a mark without the message would turn away the app's next try (DESIGN.md §3).
     */
    async firstTime(channel: string, dedupe: string): Promise<boolean> {
      const rows = await db.insert(updates).values({ channel, dedupe }).onConflictDoNothing().returning();
      return rows.length > 0;
    },

    async addInbound(m: {
      userId: string;
      channel: string;
      address: string;
      externalId: string;
      text: string;
      attachments?: Attachment[];
      at: Date;
    }): Promise<Message> {
      const [row] = await db
        .insert(messages)
        .values({ id: newId('msg'), direction: 'in', ...m, attachments: m.attachments ?? null })
        .returning();
      await db
        .update(identities)
        .set({ lastInboundAt: m.at })
        .where(and(eq(identities.channel, m.channel), eq(identities.address, m.address)));
      return row!;
    },

    async addOutbound(m: {
      userId: string;
      channel: string;
      address: string;
      externalId?: string;
      text: string;
      turnId: string;
      at?: Date;
    }): Promise<Message> {
      const [row] = await db
        .insert(messages)
        .values({ id: newId('msg'), direction: 'out', ...m, externalId: m.externalId ?? null })
        .returning();
      return row!;
    },

    /** The user's reaction on a message of ours, as it is now: none when they took it back. */
    async reactedTo(id: string, reaction: string | null, at: Date): Promise<void> {
      await db
        .update(messages)
        .set({ reaction, reactedAt: reaction ? at : null })
        .where(eq(messages.id, id));
    },

    /**
     * A reaction the user put on a message of ours, kept in the conversation as their answer to it (`reactsTo`). The
     * words say which message, so a turn that sees only the newest part of the conversation still knows.
     */
    async addReaction(m: { userId: string; on: Message; reaction: string; at: Date }): Promise<Message> {
      const said = m.on.text.replace(/\s+/g, ' ').trim();
      const [row] = await db
        .insert(messages)
        .values({
          id: newId('msg'),
          userId: m.userId,
          direction: 'in',
          channel: m.on.channel,
          address: m.on.address,
          text: `(reacted ${m.reaction} to “${said.length > 60 ? `${said.slice(0, 60)}…` : said}”)`,
          reactsTo: m.on.id,
          at: m.at,
        })
        .returning();
      return row!;
    },

    async message(id: string): Promise<Message | undefined> {
      const [row] = await db.select().from(messages).where(eq(messages.id, id));
      return row;
    },

    /** A message once its attachments are brought in: its text now says what they are, and so does what waits. */
    async broughtIn(id: string, text: string, attachments: StoredAttachment[]): Promise<void> {
      await db.update(messages).set({ text, attachments }).where(eq(messages.id, id));
      await db.update(inbox).set({ text }).where(eq(inbox.messageId, id));
    },

    async messageAt(channel: string, address: string, externalId: string): Promise<Message | undefined> {
      const [row] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.channel, channel), eq(messages.address, address), eq(messages.externalId, externalId)))
        .orderBy(desc(messages.seq))
        .limit(1);
      return row;
    },

    /** The user's latest message a turn is reading: what a reaction of ours goes on. A reaction of theirs can't take one. */
    async lastInboundOf(turnId: string): Promise<Message | undefined> {
      const [row] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.turnId, turnId), eq(messages.direction, 'in'), isNull(messages.reactsTo)))
        .orderBy(desc(messages.seq))
        .limit(1);
      return row;
    },

    /**
     * What a turn carries of the conversation (DESIGN.md §4): the latest folded note, and every message after it word
     * for word, the newest `limit` at most, leaving out what `exceptTurn` is reading.
     */
    async conversation(
      userId: string,
      exceptTurn: string | undefined,
      limit: number,
    ): Promise<{ summary?: Summary; messages: Message[] }> {
      const [summary] = await db
        .select()
        .from(summaries)
        .where(eq(summaries.userId, userId))
        .orderBy(desc(summaries.throughSeq))
        .limit(1);
      const rows = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.userId, userId),
            isNotNull(messages.turnId),
            exceptTurn ? ne(messages.turnId, exceptTurn) : undefined,
            summary ? gt(messages.seq, summary.throughSeq) : undefined,
          ),
        )
        .orderBy(desc(messages.seq))
        .limit(limit);
      return { ...(summary && { summary }), messages: rows.toReversed() };
    },

    async addSummary(s: { userId: string; text: string; throughSeq: number; throughAt: Date; usage?: ModelUsage[] }) {
      const [row] = await db
        .insert(summaries)
        .values({ id: newId('sum'), ...s, usage: s.usage ?? null })
        .returning();
      return row!;
    },

    /** The newest of the thread before this turn, oldest first: for a turn that needs only what was said lately. */
    async history(userId: string, turnId: string, limit: number): Promise<Message[]> {
      const rows = await db
        .select()
        .from(messages)
        .where(and(eq(messages.userId, userId), isNotNull(messages.turnId), ne(messages.turnId, turnId)))
        .orderBy(desc(messages.seq))
        .limit(limit);
      return rows.toReversed();
    },

    // ── the inbox ──────────────────────────────────────────────────────────────────────────────────────────
    async enqueue(item: {
      userId: string;
      kind: InboxKind;
      text: string;
      messageId?: string;
      at?: Date;
      tainted?: boolean;
      dedupe?: string;
    }) {
      const { dedupe, ...fields } = item;
      const id = dedupe
        ? 'inb_' +
          createHash('sha256')
            .update(JSON.stringify([item.userId, dedupe]))
            .digest('hex')
        : newId('inb');
      const rows = await db
        .insert(inbox)
        .values({ id, ...fields })
        .onConflictDoNothing({ target: inbox.id })
        .returning({ id: inbox.id });
      return rows.length > 0;
    },

    /** Everything waiting for the user becomes this turn's, oldest first. */
    async take(userId: string, turnId: string, exploring = false): Promise<InboxItem[]> {
      const optional = inArray(inbox.kind, ['follow_up']);
      // the items and the messages they are, both or neither: a taken item's message is this turn's to read
      const rows = await db.transaction(async tx => {
        const taken = await tx
          .update(inbox)
          .set({ turnId })
          .where(
            and(
              eq(inbox.userId, userId),
              isNull(inbox.turnId),
              exploring ? optional : inArray(inbox.kind, ['message', 'reaction', 'wakeup', 'action']),
            ),
          )
          .returning();
        const read = taken.flatMap(r => (r.messageId ? [r.messageId] : []));
        if (read.length) await tx.update(messages).set({ turnId }).where(inArray(messages.id, read));
        return taken;
      });
      return rows.toSorted((a, b) => a.seq - b.seq);
    },

    async takeAppNotices(userId: string, turnId: string, now: Date) {
      const ready = and(
        eq(inbox.userId, userId),
        inArray(inbox.kind, ['app_notice', 'app_digest']),
        isNull(inbox.turnId),
        lte(inbox.at, now),
      );
      const next = db
        .select({ id: inbox.id })
        .from(inbox)
        .where(ready)
        .orderBy(asc(inbox.at), asc(inbox.seq))
        .limit(12);
      return (
        await db
          .update(inbox)
          .set({ turnId })
          .where(and(ready, inArray(inbox.id, next)))
          .returning()
      ).toSorted((a, b) => a.seq - b.seq);
    },

    async dueAppNoticeUsers(now: Date) {
      return db
        .selectDistinct({ userId: inbox.userId })
        .from(inbox)
        .where(and(inArray(inbox.kind, ['app_notice', 'app_digest']), isNull(inbox.turnId), lte(inbox.at, now)));
    },

    async appNoticePending(turnId: string) {
      const [row] = await db
        .select({ id: inbox.id })
        .from(inbox)
        .where(and(eq(inbox.turnId, turnId), inArray(inbox.kind, ['app_notice', 'app_digest']), isNull(inbox.doneAt)))
        .limit(1);
      return !!row;
    },

    async retryAppNotices(turnId: string, ids: string[], at: Date) {
      if (ids.length)
        await db
          .update(inbox)
          .set({ turnId: null, at })
          .where(and(eq(inbox.turnId, turnId), inArray(inbox.id, ids), isNull(inbox.doneAt)));
    },

    async deferAppNotices(userId: string, turnId: string, ids: string[], at: Date) {
      await db.transaction(async tx => {
        const items = await tx
          .select()
          .from(inbox)
          .where(
            and(
              eq(inbox.userId, userId),
              eq(inbox.turnId, turnId),
              eq(inbox.kind, 'app_notice'),
              inArray(inbox.id, ids),
              isNull(inbox.doneAt),
            ),
          )
          .for('update');
        if (!items.length) return;
        const [scheduled] = await tx
          .select({ at: inbox.at })
          .from(inbox)
          .where(and(eq(inbox.userId, userId), eq(inbox.kind, 'app_digest'), isNull(inbox.turnId)))
          .orderBy(asc(inbox.at))
          .limit(1);
        const due = scheduled && scheduled.at < at ? scheduled.at : at;
        await tx
          .insert(inbox)
          .values(
            items.map(i => ({
              id: 'inb_app_digest_' + i.text,
              kind: 'app_digest' as const,
              userId,
              text: i.text,
              tainted: true,
              at: due,
            })),
          )
          .onConflictDoNothing();
      });
    },

    async finish(turnId: string): Promise<void> {
      await db.update(inbox).set({ doneAt: new Date() }).where(eq(inbox.turnId, turnId));
    },

    /**
     * After a restart: what a turn had taken and not finished waits again, and the users with anything waiting are
     * returned. Their messages are told again by the turn that takes them next, not read as history.
     */
    async reopen(): Promise<string[]> {
      await db
        .update(inbox)
        .set({ turnId: null })
        .where(and(isNotNull(inbox.turnId), isNull(inbox.doneAt)));
      const rows = await db.selectDistinct({ userId: inbox.userId }).from(inbox).where(isNull(inbox.doneAt));
      // and whoever approved something with a 👍 that hasn't run yet: their runner runs it
      const approved = await db
        .selectDistinct({ userId: actions.userId })
        .from(actions)
        .where(eq(actions.status, 'approved'));
      return [...new Set([...rows, ...approved].map(r => r.userId))];
    },

    // ── turns ──────────────────────────────────────────────────────────────────────────────────────────────
    async startTurn(turn: {
      id: string;
      userId: string;
      kind: 'interactive' | 'background';
      own?: boolean;
    }): Promise<void> {
      await db.insert(turns).values(turn);
    },

    /**
     * The last few times the agent spoke on its own time, newest first, and how each landed: the user wrote within a
     * day and before it spoke unasked again (replied), else reacted to any of it, else it is under a day old (pending),
     * else it was let go (ignored).
     */
    async landings(userId: string, now: Date, limit = 5): Promise<Landing[]> {
      const spoken = await db
        .select({ turnId: messages.turnId, first: sql<number>`min(${messages.seq})`.mapWith(Number) })
        .from(messages)
        .innerJoin(turns, eq(turns.id, messages.turnId))
        .where(and(eq(turns.userId, userId), eq(turns.own, true), eq(messages.direction, 'out')))
        .groupBy(messages.turnId)
        .orderBy(desc(sql`min(${messages.seq})`))
        .limit(limit);
      if (!spoken.length) return [];
      const said = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.direction, 'out'),
            inArray(
              messages.turnId,
              spoken.map(s => s.turnId!),
            ),
          ),
        )
        .orderBy(asc(messages.seq));
      const out: Landing[] = [];
      let next: Date | undefined;
      for (const s of spoken) {
        const all = said.filter(m => m.turnId === s.turnId);
        const first = all[0]!;
        const until = new Date(Math.min(+first.at + ANSWER_MS, +(next ?? Infinity)));
        next = first.at;
        const [answer] = await db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.userId, userId),
              eq(messages.direction, 'in'),
              // a reaction of theirs is `reacted`, below
              isNull(messages.reactsTo),
              gt(messages.at, first.at),
              lt(messages.at, until),
            ),
          )
          .limit(1);
        const reaction = all.find(m => m.reaction)?.reaction;
        const base = { at: first.at, text: first.text };
        if (answer) out.push({ ...base, outcome: 'replied' });
        else if (reaction) out.push({ ...base, outcome: 'reacted', reaction });
        else out.push({ ...base, outcome: +now - +first.at < ANSWER_MS ? 'pending' : 'ignored' });
      }
      return out;
    },

    async endTurn(
      id: string,
      result: {
        outcome: string;
        error?: string;
        steps: number;
        toolCalls: number;
        tainted: boolean;
        usage: ModelUsage[];
      },
    ): Promise<void> {
      await db
        .update(turns)
        .set({ ...result, error: result.error ?? null, endedAt: new Date() })
        .where(eq(turns.id, id));
    },

    async recordToolCall(call: {
      key: string;
      turnId: string;
      userId: string;
      name: string;
      args: unknown;
      result?: ToolResult;
      blocked?: string;
      durationMs?: number;
    }): Promise<void> {
      await db.insert(toolCalls).values(call).onConflictDoNothing();
    },

    // ── memory ─────────────────────────────────────────────────────────────────────────────────────────────
    async memories(userId: string): Promise<Memory[]> {
      return db.select().from(memories).where(eq(memories.userId, userId)).orderBy(asc(memories.createdAt));
    },

    async remember(userId: string, text: string): Promise<Memory> {
      const [row] = await db
        .insert(memories)
        .values({ id: newId('mem'), userId, text })
        .returning();
      return row!;
    },

    async forget(userId: string, id: string): Promise<boolean> {
      const rows = await db
        .delete(memories)
        .where(and(eq(memories.userId, userId), eq(memories.id, id)))
        .returning();
      return rows.length > 0;
    },

    // ── what is on its mind ────────────────────────────────────────────────────────────────────────────────
    async threads(userId: string): Promise<Thread[]> {
      return db.select().from(threads).where(eq(threads.userId, userId)).orderBy(asc(threads.createdAt));
    },

    async addThread(userId: string, text: string, now: Date): Promise<Thread> {
      const [row] = await db
        .insert(threads)
        .values({ id: newId('thr'), userId, text, createdAt: now, updatedAt: now })
        .returning();
      return row!;
    },

    /** False when there is no such line of theirs. */
    async rewriteThread(userId: string, id: string, text: string, now: Date): Promise<boolean> {
      const rows = await db
        .update(threads)
        .set({ text, updatedAt: now })
        .where(and(eq(threads.userId, userId), eq(threads.id, id)))
        .returning();
      return rows.length > 0;
    },

    async dropThread(userId: string, id: string): Promise<boolean> {
      const rows = await db
        .delete(threads)
        .where(and(eq(threads.userId, userId), eq(threads.id, id)))
        .returning();
      return rows.length > 0;
    },

    // ── wakeups ────────────────────────────────────────────────────────────────────────────────────────────
    async explorers() {
      return db
        .select({ id: users.id, timezone: users.timezone, seat: users.seat, createdAt: users.createdAt })
        .from(users)
        .where(and(isNotNull(users.timezone), isNotNull(users.seat), eq(users.explore, true)));
    },

    /** When the user last wrote, leaving out what `exceptTurn` is reading; nothing if they never did. */
    async lastHeard(userId: string, exceptTurn?: string): Promise<Date | undefined> {
      const [row] = await db
        .select({ at: messages.at })
        .from(messages)
        .where(
          and(
            eq(messages.userId, userId),
            eq(messages.direction, 'in'),
            // what a turn has read before: a message still waiting belongs to the present, not to the silence
            exceptTurn ? and(isNotNull(messages.turnId), ne(messages.turnId, exceptTurn)) : undefined,
          ),
        )
        .orderBy(desc(messages.seq))
        .limit(1);
      return row?.at;
    },

    async addWakeup(w: {
      userId: string;
      note: string;
      nextAt: Date;
      cron?: string;
      timezone?: string;
      followUp?: boolean;
    }) {
      const [row] = await db
        .insert(wakeups)
        .values({ id: newId('rem'), ...w, cron: w.cron ?? null, timezone: w.timezone ?? null })
        .returning();
      return row!;
    },

    /** A condition handed to the scheduler to test every `everyMin` minutes, from `checkAt` on, until `until`. */
    async addWatch(w: {
      userId: string;
      note: string;
      check: string;
      everyMin: number;
      checkAt: Date;
      until: Date;
      timezone?: string;
      followUp?: boolean;
    }) {
      const [row] = await db
        .insert(wakeups)
        .values({ id: newId('rem'), ...w, timezone: w.timezone ?? null })
        .returning();
      return row!;
    },

    /**
     * The agent's own wake-ups in a stretch of time (a local day): those that fired in it, and those still set for
     * it. Canceled ones don't count, nor do watches: waiting on them costs no turn.
     */
    async looksIn(userId: string, from: Date, to: Date): Promise<{ used: number; planned: number }> {
      const rows = await db
        .select({ status: wakeups.status, nextAt: wakeups.nextAt, lastFiredAt: wakeups.lastFiredAt })
        .from(wakeups)
        .where(
          and(
            eq(wakeups.userId, userId),
            eq(wakeups.followUp, true),
            ne(wakeups.status, 'canceled'),
            isNull(wakeups.check),
          ),
        );
      const within = (t: Date | null) => !!t && t >= from && t < to;
      return {
        used: rows.filter(r => within(r.lastFiredAt)).length,
        planned: rows.filter(r => r.status === 'active' && within(r.nextAt)).length,
      };
    },

    /** Puts a wake-up of the agent's own on the table under a fixed id; false when that id was there already. */
    async seedLook(w: { id: string; userId: string; note: string; nextAt: Date; timezone: string }): Promise<boolean> {
      const rows = await db
        .insert(wakeups)
        .values({ ...w, followUp: true })
        .onConflictDoNothing({ target: wakeups.id })
        .returning();
      return rows.length > 0;
    },

    async wakeups(userId: string): Promise<Wakeup[]> {
      return db
        .select()
        .from(wakeups)
        .where(and(eq(wakeups.userId, userId), eq(wakeups.status, 'active')))
        .orderBy(asc(wakeups.nextAt));
    },

    async cancelWakeup(userId: string, id: string): Promise<boolean> {
      const rows = await db
        .update(wakeups)
        .set({ status: 'canceled', nextAt: null })
        .where(and(eq(wakeups.userId, userId), eq(wakeups.id, id), eq(wakeups.status, 'active')))
        .returning();
      return rows.length > 0;
    },

    async dueWakeups(now: Date): Promise<Wakeup[]> {
      return db
        .select()
        .from(wakeups)
        .where(and(eq(wakeups.status, 'active'), lte(wakeups.nextAt, now)))
        .orderBy(asc(wakeups.nextAt));
    },

    /**
     * Marks a due wakeup fired and sets when it comes due next (never again: `next` undefined). False when someone
     * else got to it first.
     */
    async fireWakeup(w: Wakeup, now: Date, next: Date | undefined, text: string): Promise<boolean> {
      return db.transaction(async tx => {
        const rows = await tx
          .update(wakeups)
          .set({ lastFiredAt: now, nextAt: next ?? null, status: next ? 'active' : 'done' })
          .where(and(eq(wakeups.id, w.id), eq(wakeups.status, 'active'), eq(wakeups.nextAt, w.nextAt!)))
          .returning();
        if (!rows.length) return false;
        await tx
          .insert(inbox)
          .values({ id: newId('inb'), userId: w.userId, kind: w.followUp ? 'follow_up' : 'wakeup', at: now, text });
        return true;
      });
    },

    async dueChecks(now: Date): Promise<Wakeup[]> {
      return db
        .select()
        .from(wakeups)
        .where(and(eq(wakeups.status, 'active'), isNotNull(wakeups.check), lte(wakeups.checkAt, now)))
        .orderBy(asc(wakeups.checkAt));
    },

    /** Takes a due watch's run by moving its next run to `next`; false when another scheduler took it first. */
    async claimCheck(w: Wakeup, next: Date): Promise<boolean> {
      const rows = await db
        .update(wakeups)
        .set({ checkAt: next })
        .where(and(eq(wakeups.id, w.id), eq(wakeups.status, 'active'), eq(wakeups.checkAt, w.checkAt!)))
        .returning({ id: wakeups.id });
      return rows.length > 0;
    },

    /** A watch's run went through: the count of broken runs in a row starts over. */
    async checkHeld(id: string): Promise<void> {
      await db
        .update(wakeups)
        .set({ failures: 0 })
        .where(and(eq(wakeups.id, id), eq(wakeups.status, 'active')));
    },

    /** A watch's run broke; how many have in a row now, or undefined when the watch is no longer active. */
    async checkBroke(id: string): Promise<number | undefined> {
      const [row] = await db
        .update(wakeups)
        .set({ failures: sql`${wakeups.failures} + 1` })
        .where(and(eq(wakeups.id, id), eq(wakeups.status, 'active')))
        .returning({ failures: wakeups.failures });
      return row?.failures;
    },

    /**
     * Ends a watch (it fired, expired or broke) and, with `wake`, puts what the agent is told in its inbox, in one
     * go. False when it was no longer active: canceled meanwhile, or ended by another scheduler.
     */
    async endWatch(
      w: Wakeup,
      now: Date,
      { fired = false, wake }: { fired?: boolean; wake?: { kind: InboxKind; text: string; tainted: boolean } } = {},
    ): Promise<boolean> {
      return db.transaction(async tx => {
        const rows = await tx
          .update(wakeups)
          .set({ status: 'done', checkAt: null, ...(fired && { lastFiredAt: now }) })
          .where(and(eq(wakeups.id, w.id), eq(wakeups.status, 'active')))
          .returning({ id: wakeups.id });
        if (!rows.length) return false;
        if (wake) await tx.insert(inbox).values({ id: newId('inb'), userId: w.userId, at: now, ...wake });
        return true;
      });
    },

    // ── actions waiting for the user ───────────────────────────────────────────────────────────────────────
    async addAction(a: {
      userId: string;
      turnId: string;
      tool: string;
      account?: string;
      args: unknown;
      expiresAt: Date;
    }) {
      const [row] = await db
        .insert(actions)
        .values({ id: newId('act'), ...a })
        .returning();
      return row!;
    },

    async action(userId: string, id: string): Promise<Action | undefined> {
      const [row] = await db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, userId), eq(actions.id, id)));
      return row;
    },

    async pendingActions(userId: string, now: Date): Promise<Action[]> {
      return db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, userId), eq(actions.status, 'pending'), gt(actions.expiresAt, now)))
        .orderBy(asc(actions.createdAt));
    },

    /** Moves an action from one state to another; false when it had already left `from` (decided twice). */
    async moveAction(id: string, from: ActionStatus, to: ActionStatus, result?: ToolResult): Promise<boolean> {
      const rows = await db
        .update(actions)
        .set({ status: to, decidedAt: new Date(), ...(result && { result }) })
        .where(and(eq(actions.id, id), eq(actions.status, from)))
        .returning();
      return rows.length > 0;
    },

    /** The user agreed with changes: the action runs with these arguments instead. False when it no longer waits. */
    async reviseAction(id: string, args: unknown): Promise<boolean> {
      const rows = await db
        .update(actions)
        .set({ args })
        .where(and(eq(actions.id, id), eq(actions.status, 'pending')))
        .returning();
      return rows.length > 0;
    },

    /** The actions a turn left waiting are asked about in this message: a reaction on it decides them. */
    async askedIn(turnId: string, messageId: string): Promise<void> {
      await db
        .update(actions)
        .set({ askMessageId: messageId })
        .where(and(eq(actions.turnId, turnId), eq(actions.status, 'pending')));
    },

    /**
     * The user reacted to the message that asked: every action asked in it that still waits is approved (it runs in
     * their runner, `approvedActions`) or dropped. The actions decided.
     */
    async decideAskedIn(userId: string, messageId: string, to: 'approved' | 'rejected', now: Date): Promise<Action[]> {
      return db
        .update(actions)
        .set({ status: to, decidedAt: now })
        .where(
          and(
            eq(actions.userId, userId),
            eq(actions.askMessageId, messageId),
            eq(actions.status, 'pending'),
            gt(actions.expiresAt, now),
          ),
        )
        .returning();
    },

    /** What the user approved with a reaction and hasn't run yet, oldest first. */
    async approvedActions(userId: string): Promise<Action[]> {
      return db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, userId), eq(actions.status, 'approved')))
        .orderBy(asc(actions.createdAt));
    },

    // ── outside accounts ───────────────────────────────────────────────────────────────────────────────────
    async addLink(link: {
      userId: string;
      provider: string;
      verifier: string;
      scopes?: string;
      expiresAt: Date;
    }): Promise<string> {
      const code = randomBytes(16).toString('hex');
      await db.insert(links).values({ code, ...link });
      return code;
    },

    /** A link that can still be used. */
    async link(code: string, now: Date): Promise<Link | undefined> {
      const [row] = await db
        .select()
        .from(links)
        .where(and(eq(links.code, code), isNull(links.usedAt), gt(links.expiresAt, now)));
      return row;
    },

    /** Spends the link: it finishes one sign-in. Undefined when it was spent or ran out. */
    async useLink(code: string, now: Date): Promise<Link | undefined> {
      const [row] = await db
        .update(links)
        .set({ usedAt: now })
        .where(and(eq(links.code, code), isNull(links.usedAt), gt(links.expiresAt, now)))
        .returning();
      return row;
    },

    /** A user has one account per provider: connecting again replaces it. */
    async saveConnection(
      c: {
        userId: string;
        provider: string;
        account: string;
        scopes: string;
        refreshToken: string;
        accessToken?: string;
        accessExpiresAt?: Date;
      },
      replacement?: { previousId: string | null; keepSync: boolean },
    ): Promise<Connection> {
      const fresh = { ...c, cursor: null, syncedAt: null, backfilledAt: null, status: 'active' as const, error: null };
      const id = newId('con');
      const [row] = await db
        .insert(connections)
        .values({ id, ...fresh })
        .onConflictDoUpdate({
          target: [connections.userId, connections.provider],
          // Two consent pages may finish together. Only replace the grant whose scopes were checked.
          setWhere: replacement ? eq(connections.id, replacement.previousId ?? '') : undefined,
          set: {
            ...fresh,
            id,
            accessToken: c.accessToken ?? null,
            accessExpiresAt: c.accessExpiresAt ?? null,
            cursor: replacement?.keepSync ? connections.cursor : null,
            syncedAt: replacement?.keepSync ? connections.syncedAt : null,
            backfilledAt: replacement?.keepSync ? connections.backfilledAt : null,
          },
        })
        .returning();
      if (!row) throw new Error('The Google connection has changed. Get a new sign-in link.');
      return row;
    },

    async connection(userId: string, provider: string): Promise<Connection | undefined> {
      const [row] = await db
        .select()
        .from(connections)
        .where(and(eq(connections.userId, userId), eq(connections.provider, provider)));
      return row;
    },

    async connectionById(id: string): Promise<Connection | undefined> {
      const [row] = await db.select().from(connections).where(eq(connections.id, id));
      return row;
    },

    async activeConnections(provider: string): Promise<Connection[]> {
      return db
        .select()
        .from(connections)
        .where(and(eq(connections.provider, provider), eq(connections.status, 'active')));
    },

    async updateConnection(
      id: string,
      patch: Partial<
        Pick<
          Connection,
          'accessToken' | 'accessExpiresAt' | 'cursor' | 'syncedAt' | 'backfilledAt' | 'status' | 'error'
        >
      >,
    ): Promise<void> {
      await db.update(connections).set(patch).where(eq(connections.id, id));
    },

    async breakConnection(id: string, error: string): Promise<boolean> {
      const rows = await db
        .update(connections)
        .set({ status: 'broken', error })
        .where(and(eq(connections.id, id), eq(connections.status, 'active')))
        .returning({ id: connections.id });
      return rows.length > 0;
    },

    async removeConnection(id: string): Promise<void> {
      await db.delete(connections).where(eq(connections.id, id));
    },
  };
}
