/**
 * Everything the core keeps (DESIGN.md §9). One user, one thread; a deployment may hold a few users (a household),
 * and every row but the dedupe table belongs to exactly one of them.
 * Change a table here, then `pnpm db:generate` writes the next migration into drizzle/.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { ShortcutSettings } from '../connect/shortcut-data.ts';
import type { PhoneSnapshot, PhoneWrite } from '../connect/iphone-data.ts';
import type { Attachment } from '../channel.ts';
import type { ModelUsage } from '../agent/llm.ts';
import type { ToolResult } from '../agent/tools.ts';

/**
 * An attachment as kept: what the chat app said about it, and once it has been brought in, where it lies on the
 * agent's computer (`path`), the picture the model is shown for it (`view`: the image itself resized, or a video's
 * frames in a grid), or why it couldn't be brought in (`error`).
 */
export type StoredAttachment = Attachment & { path?: string; view?: string; error?: string };

const time = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name'),
  /** IANA name; unknown until the user says where they are */
  timezone: text('timezone'),
  /**
   * the agent may look around on its own once a day, at a time that differs from day to day and never sits on the
   * hour (src/gateway/scheduler.ts): no fixed slot for the user to learn to ignore
   */
  explore: boolean('explore').notNull().default(true),
  /** BCP 47, as first reported by a chat app; the agent answers in whatever the user writes */
  language: text('language'),
  /** the one whose deployment this is: the first to come in. Only they can invite others */
  owner: boolean('owner').notNull().default(false),
  /** which of the deployment's computers is theirs alone (its place in the configured list); none when all are taken */
  seat: integer('seat').unique(),
  createdAt: time('created_at').notNull().defaultNow(),
});

/** A link the owner hands to someone to let them in. It works once. */
export const invites = pgTable('invites', {
  code: text('code').primaryKey(),
  createdBy: text('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: time('created_at').notNull().defaultNow(),
  expiresAt: time('expires_at').notNull(),
  usedBy: text('used_by').references(() => users.id),
  usedAt: time('used_at'),
});

/** A user as one chat app knows them. A user can have several; replies go where they last wrote. */
export const identities = pgTable(
  'identities',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    channel: text('channel').notNull(),
    address: text('address').notNull(),
    lastInboundAt: time('last_inbound_at'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  t => [uniqueIndex('identities_channel_address').on(t.channel, t.address), index('identities_user').on(t.userId)],
);

/** Updates already taken in, so an app delivering one twice changes nothing. */
export const updates = pgTable(
  'updates',
  {
    channel: text('channel').notNull(),
    dedupe: text('dedupe').notNull(),
    at: time('at').notNull().defaultNow(),
  },
  t => [primaryKey({ columns: [t.channel, t.dedupe] })],
);

/** The thread: every message either way, across all the user's chat apps, in the order it happened. */
export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    direction: text('direction').$type<'in' | 'out'>().notNull(),
    channel: text('channel').notNull(),
    address: text('address').notNull(),
    /** the chat app's id of it; none for a message that could not be delivered */
    externalId: text('external_id'),
    text: text('text').notNull(),
    attachments: jsonb('attachments').$type<StoredAttachment[]>(),
    /** in: the turn that read it (none yet: it is still waiting); out: the turn that said it */
    turnId: text('turn_id'),
    at: time('at').notNull().defaultNow(),
    /** out: the user's reaction on it now (several emoji joined), so the agent learns how what it said unasked landed */
    reaction: text('reaction'),
    reactedAt: time('reacted_at'),
    /**
     * in: not words but a reaction the user put on a message of ours, this one: the agent reads it in the conversation
     * like anything else they said (DESIGN.md §4). It has no id in the chat app and can't itself be reacted to.
     */
    reactsTo: text('reacts_to'),
  },
  t => [
    index('messages_user_seq').on(t.userId, t.seq),
    index('messages_external').on(t.channel, t.address, t.externalId),
    // what a turn read: the message a reaction of ours goes on (store.lastInboundOf)
    index('messages_turn').on(t.turnId),
  ],
);

export type InboxKind = 'message' | 'reaction' | 'wakeup' | 'action' | 'follow_up' | 'app_notice' | 'app_digest';

/**
 * What waits for the agent, per user and in order: something the user wrote, a reminder that came due, an action they
 * approved with a reaction. A turn takes everything waiting at once.
 */
export const inbox = pgTable(
  'inbox',
  {
    id: text('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind').$type<InboxKind>().notNull(),
    /** what the turn is told */
    text: text('text').notNull(),
    /** message: the message it is */
    messageId: text('message_id'),
    /** it carries words the user didn't write (a mail's subject, its sender): the turn that reads it is tainted */
    tainted: boolean('tainted').notNull().default(false),
    at: time('at').notNull().defaultNow(),
    turnId: text('turn_id'),
    doneAt: time('done_at'),
  },
  t => [
    index('inbox_open').on(t.userId, t.seq),
    // what a turn took: finished, retried or deferred by it (store.finish and the app notices), and never cleared away
    index('inbox_turn').on(t.turnId),
    index('inbox_app_notices_due')
      .on(t.at, t.userId)
      .where(sql`turn_id is null and kind in ('app_notice','app_digest')`),
  ],
);

export const turns = pgTable(
  'turns',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind').$type<'interactive' | 'background'>().notNull(),
    /** a turn on the agent's own time (every item a `follow_up`): what it says there it said unasked */
    own: boolean('own').notNull().default(false),
    outcome: text('outcome'),
    error: text('error'),
    steps: integer('steps'),
    toolCalls: integer('tool_calls'),
    tainted: boolean('tainted'),
    usage: jsonb('usage').$type<ModelUsage[]>(),
    startedAt: time('started_at').notNull().defaultNow(),
    endedAt: time('ended_at'),
  },
  t => [index('turns_user').on(t.userId, t.startedAt)],
);

/** Every tool call a turn made or was refused: the record of what the agent did. */
export const toolCalls = pgTable(
  'tool_calls',
  {
    key: text('key').primaryKey(),
    turnId: text('turn_id').notNull(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    args: jsonb('args'),
    result: jsonb('result').$type<ToolResult>(),
    blocked: text('blocked'),
    durationMs: integer('duration_ms'),
    at: time('at').notNull().defaultNow(),
  },
  t => [index('tool_calls_turn').on(t.turnId)],
);

/** What the agent keeps about the user between conversations: short lines, all of them in every turn. */
export const memories = pgTable(
  'memories',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    text: text('text').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  t => [index('memories_user').on(t.userId)],
);

/**
 * What the agent keeps on its mind for the user: a few things going on now that will change and then end. Unlike
 * memories, a line is rewritten as the thing moves on, so it carries when it last was.
 */
export const threads = pgTable(
  'threads',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    text: text('text').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  t => [index('threads_user').on(t.userId)],
);

/**
 * The earlier conversation folded into a note the agent wrote (DESIGN.md §4): a turn carries the latest note and the
 * messages after `throughSeq` word for word. The messages themselves are kept; folding only changes what is shown.
 */
export const summaries = pgTable(
  'summaries',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    text: text('text').notNull(),
    /** the last message folded in */
    throughSeq: bigint('through_seq', { mode: 'number' }).notNull(),
    throughAt: time('through_at').notNull(),
    usage: jsonb('usage').$type<ModelUsage[]>(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  t => [index('summaries_user').on(t.userId, t.throughSeq)],
);

/**
 * When the agent wakes by itself: at a time, once (`cron` empty) or on a schedule; or when a condition holds (`check`:
 * a watch, with no `nextAt`), which the scheduler tests on the user's computer without waking the model.
 */
export const wakeups = pgTable(
  'wakeups',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    /** what to do when it comes due, written by the agent for its later self */
    note: text('note').notNull(),
    followUp: boolean('follow_up').notNull().default(false),
    /** when it next comes due; none once it is over, and none for a watch */
    nextAt: time('next_at'),
    cron: text('cron'),
    timezone: text('timezone'),
    status: text('status').$type<'active' | 'done' | 'canceled'>().notNull().default('active'),
    lastFiredAt: time('last_fired_at'),
    createdAt: time('created_at').notNull().defaultNow(),
    /** a watch: the bash command that says whether the condition holds (exit 0) or not yet (exit 1) */
    check: text('check'),
    /** a watch: minutes between runs */
    everyMin: integer('every_min'),
    /** a watch: when it is next run */
    checkAt: time('check_at'),
    /** a watch: when it gives up */
    until: time('until'),
    /** a watch: runs in a row that ended neither 0 nor 1 */
    failures: integer('failures').notNull().default(0),
  },
  t => [
    index('wakeups_due').on(t.status, t.nextAt),
    index('wakeups_checks').on(t.status, t.checkAt),
    index('wakeups_user').on(t.userId),
  ],
);

/** `approved`: the user put a 👍 on the ask; it runs in their own runner, between turns (DESIGN.md §5) */
export type ActionStatus = 'pending' | 'approved' | 'running' | 'done' | 'rejected' | 'expired';

/** A tool call the gate held back, waiting for the user's word (DESIGN.md §5). */
export const actions = pgTable(
  'actions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    /** the turn that wanted it; that turn can't approve it itself */
    turnId: text('turn_id').notNull(),
    tool: text('tool').notNull(),
    account: text('account'),
    args: jsonb('args').notNull(),
    /** the message that asked the user: a 👍 on it approves */
    askMessageId: text('ask_message_id'),
    status: text('status').$type<ActionStatus>().notNull().default('pending'),
    result: jsonb('result').$type<ToolResult>(),
    createdAt: time('created_at').notNull().defaultNow(),
    expiresAt: time('expires_at').notNull(),
    decidedAt: time('decided_at'),
  },
  t => [index('actions_user').on(t.userId, t.status), index('actions_ask').on(t.askMessageId)],
);

/**
 * A one-time link the user opens in a browser to let the assistant into an outside account (DESIGN.md §8): the only
 * thing that doesn't happen in the conversation.
 */
export const links = pgTable('links', {
  code: text('code').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  provider: text('provider').notNull(),
  /** PKCE: what proves to the provider that the one finishing the sign-in is the one who started it */
  verifier: text('verifier').notNull(),
  /** Requested Google scopes; links issued before multiple services were supported are Gmail-only. */
  scopes: text('scopes'),
  createdAt: time('created_at').notNull().defaultNow(),
  expiresAt: time('expires_at').notNull(),
  usedAt: time('used_at'),
});

export type ConnectionStatus = 'active' | 'broken';

/** An outside account a user let the assistant into. Its keys stay here, in the assistant; never on a computer. */
export const connections = pgTable(
  'connections',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    provider: text('provider').notNull(),
    /** which account it is, as the provider names it (a mail address) */
    account: text('account').notNull(),
    scopes: text('scopes').notNull(),
    refreshToken: text('refresh_token').notNull(),
    accessToken: text('access_token'),
    accessExpiresAt: time('access_expires_at'),
    /** how far syncing has come, in the provider's own terms (Gmail: a history id) */
    cursor: text('cursor'),
    syncedAt: time('synced_at'),
    /** when the mail from before the connection had all been brought over; until then it is still coming, in batches */
    backfilledAt: time('backfilled_at'),
    status: text('status').$type<ConnectionStatus>().notNull().default('active'),
    error: text('error'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  t => [uniqueIndex('connections_user_provider').on(t.userId, t.provider)],
);

/** An iPhone belongs to the user who issued its one-time pairing link. Re-pairing rotates its generation. */
export const iphoneDevices = pgTable('iphone_devices', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id),
  pairHash: text('pair_hash').unique(),
  pairExpiresAt: time('pair_expires_at'),
  deviceId: text('device_id').unique(),
  tokenHash: text('token_hash').unique(),
  receiptHash: text('receipt_hash').unique(),
  receivedAt: time('received_at'),
  notificationAt: time('notification_at'),
  revision: integer('revision').notNull().default(0),
  shortcut: jsonb('shortcut').$type<ShortcutSettings>(),
  snapshot: jsonb('snapshot').$type<PhoneSnapshot>(),
});

// Historical table from migration 0005. Old queues are cleared when a user replaces or revokes a pairing.
export const iphoneWrites = pgTable(
  'iphone_writes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => iphoneDevices.userId, { onDelete: 'cascade' }),
    deviceId: text('device_id').notNull(),
    payload: jsonb('payload').$type<PhoneWrite>().notNull(),
    status: text('status').$type<'pending' | 'claimed' | 'done' | 'failed' | 'canceled'>().notNull().default('pending'),
    createdAt: time('created_at').notNull().defaultNow(),
    expiresAt: time('expires_at').notNull(),
  },
  t => [index('iphone_writes_device').on(t.userId, t.deviceId, t.status, t.createdAt)],
);
