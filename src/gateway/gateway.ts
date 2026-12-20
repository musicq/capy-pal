/**
 * The gateway (DESIGN.md §3): everything between the chat apps and the agent. It knows who a message is from, keeps
 * the one thread, runs one turn at a time per user, and carries what the agent says back to wherever the user last
 * wrote. The agent never sees a chat app, and an adapter never sees a user.
 */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { reactionOn, type Channel, type Image, type Inbound, type MediaKind, type Quoted } from '../channel.ts';
import { readAppNotices, deferAppNotifications } from '../agent/app-notifications.ts';
import type { Computer } from '../computer.ts';
import { createActions, decidedText, type Actions } from '../agent/builtin/actions.ts';
import { fileTools, type SendFile } from '../agent/builtin/files.ts';
import { INVITE_TTL_MS, inviteTool, type Invite } from '../agent/builtin/invite.ts';
import { memoryTools } from '../agent/builtin/memory.ts';
import { mindTools } from '../agent/builtin/mind.ts';
import { passTool } from '../agent/builtin/pass.ts';
import { tellTool } from '../agent/builtin/tell.ts';
import { profileTools } from '../agent/builtin/profile.ts';
import { reactTool } from '../agent/builtin/react.ts';
import { CHECK_TIMEOUT_MS, reminderTools, type RunCheck } from '../agent/builtin/reminders.ts';
import { shellTool } from '../agent/builtin/shell.ts';
import { sharePageTool } from '../agent/builtin/share-page.ts';
import type { GateSettings } from '../agent/gate.ts';
import type { Limits } from '../agent/loop.ts';
import { fold } from '../agent/compact.ts';
import type { Llm } from '../agent/llm.ts';
import { happenedText, saidText } from '../agent/soul.ts';
import type { LoopResult } from '../agent/loop.ts';
import type { Tool } from '../agent/tools.ts';
import { runTurn } from '../agent/turn.ts';
import type { InboxItem, Store, User } from '../store/index.ts';
import { createMedia, passedOn, pendingNotes, WORDS as MEDIA_WORDS } from './media.ts';

export interface GatewayOptions {
  store: Store;
  llm: Llm;
  channels: Channel[];
  /** Who may become a user by writing in. Everyone else is told once that it is invite-only. */
  admits: (channel: string, address: string) => boolean;
  /**
   * Whether this message, from someone not yet known, makes them a user: it carries the pairing code a fresh
   * deployment prints. The message itself is then only an opening, not something said.
   */
  claims?: (m: Inbound) => boolean;
  /**
   * The agents' computers, one per user and never shared: a user's `seat` is theirs in this list. Its shell, and where
   * what the user sends is put. A user without one (none configured, or all taken) only has pictures opened.
   */
  computers?: Computer[];
  /** The assistant's own pairing and account pages must never get an external preview. */
  privateWebOrigin?: string;
  /** tools besides the built-in ones, the same for everyone */
  tools?: Tool[];
  /** tools that depend on who it is: what the accounts they connected can do (src/connect) */
  toolsFor?: (user: User) => Promise<Tool[]>;
  gateSettings?: GateSettings;
  /** for a turn someone is waiting on, instead of INTERACTIVE_LIMITS */
  limits?: Limits;
  now?: () => Date;
  log?: (line: string, detail?: unknown) => void;
}

export interface Gateway {
  /** Starts every channel and picks up what was left waiting. Resolves when `signal` aborts and the channels stop. */
  start(signal: AbortSignal): Promise<void>;
  /**
   * An update from a chat app; resolves once it is stored (the turn runs after), and does nothing slower than that: a
   * chat app waits on it before it hands over the next update, anyone's.
   */
  receive(m: Inbound): Promise<void>;
  /**
   * Something that happened without the user writing (a reminder came due, mail arrived): the agent takes a turn on
   * it. `tainted` when the text holds words someone else wrote: the turn then counts as having read outside content.
   */
  wake(userId: string, text: string, options?: { tainted?: boolean; dedupe?: string }): Promise<void>;
  /** Run an inbox item that another store transaction already committed. */
  resume(userId: string): void;
  canExplore(user: Pick<User, 'id' | 'seat'>): Promise<boolean>;
  /** Runs a watch's check on that user's own computer (src/agent/builtin/reminders.ts). */
  runCheck: RunCheck;
  /** Resolves when no turn is running and nothing waits. For tests and a clean shutdown. */
  idle(): Promise<void>;
}

/** Sent as they are, without the model, to people whose language isn't known: English first, then Chinese. */
export const NOT_ADMITTED = (address: string) =>
  `This assistant is invite-only for now. Send this ID to whoever invited you: ${address}\n目前只对受邀用户开放，把这个 ID 发给邀请你的人：${address}`;
export const TURN_FAILED = 'Something went wrong on my side. Please try again.\n刚才出了点问题，没办成。再说一次试试。';

const QUOTE_CHARS = 1_500;

/**
 * The message a reply points at, as a note in front of the reply: "this one" and "that part" then mean something.
 * `ours` is our own record of that message, when we have it.
 */
export function quoteNote(q: Quoted, ours?: string): string {
  const whose =
    q.by === 'agent'
      ? 'a message you sent earlier'
      : q.by === 'user'
        ? 'a message they sent earlier themselves'
        : `a message from elsewhere${q.name ? ` (from ${q.name})` : ''}, written by someone else`;
  const carried = (q.media ?? []).map(a => `${MEDIA_WORDS[a.kind]}${a.name ? ` (${a.name})` : ''}`).join(', ');
  const whole = (ours ?? q.text ?? '').trim();
  const clip = (s: string) => (s.length > QUOTE_CHARS ? `${s.slice(0, QUOTE_CHARS)}…` : s);
  return [
    `[This message of theirs replies to ${whose}${carried ? `, which contained ${carried}` : ''}.${whole ? ' Its text:' : q.part ? '' : ' It had no text.'}`,
    whole && `“${clip(whole)}”`,
    q.part && `The part they highlighted: “${clip(q.part)}”`,
    'End of the quote; what follows is what they are saying now]',
  ]
    .filter(Boolean)
    .join('\n');
}

/** what a chat app will carry for a bot (Telegram: 50 MB) */
const MAX_SEND = 48 * 1024 * 1024;
const SEND_KINDS: Record<string, MediaKind> = {
  '.jpg': 'image',
  '.jpeg': 'image',
  '.png': 'image',
  '.webp': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.mp3': 'audio',
  '.m4a': 'audio',
  '.ogg': 'audio',
  '.wav': 'audio',
};
const SENT_WORDS: Record<MediaKind, string> = {
  image: 'an image',
  video: 'a video',
  audio: 'an audio clip',
  voice: 'a voice message',
  file: 'a file',
};

const APPROVING = new Set(['👍', '👌', '❤', '❤️']);
const REJECTING = new Set(['👎']);
/** Telegram shows "typing" for five seconds at most; refresh a little before */
const TYPING_EVERY_MS = 4_000;
/** a fold is one model call over a few days of talk; past this it is tried again next time */
const FOLD_TIMEOUT_MS = 180_000;

export function createGateway(options: GatewayOptions): Gateway {
  const { store, llm } = options;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const channels = new Map(options.channels.map(c => [c.id, c]));
  /** users with a runner going: one turn at a time per user */
  const running = new Map<string, Promise<void>>();
  /** users something arrived for while their runner was going */
  const again = new Set<string>();
  /** folds under way, one per user at most (tidy) */
  const folding = new Map<string, Promise<void>>();
  /** aborts when the gateway is told to stop: a fold under way gives up, and the next idle moment tries again */
  let stopped: AbortSignal | undefined;
  const turnedAway = new Set<string>();

  /** the turns that have put their one reaction: a second would only replace the first */
  const reacted = new Set<string>();
  const react = async (turnId: string, emoji: string): Promise<string | undefined> => {
    if (reacted.has(turnId))
      return 'You already reacted in this turn, and one reaction per turn is the limit. If you have more to say, just write it.';
    const message = await store.lastInboundOf(turnId);
    if (!message?.externalId) return 'There is no message to react to right now; reply in words.';
    const channel = channels.get(message.channel);
    const can = channel?.capabilities.reactions;
    if (!can) return "This chat app doesn't support reactions; reply in words.";
    const known = reactionOn(can, emoji);
    if (!known)
      return can === 'any'
        ? 'That is not an emoji. React with exactly one emoji, or reply in words.'
        : `This chat app can't react with ${emoji}. The only ones available: ${can.join(' ')}. Pick the closest, or reply in words.`;
    await channel.send(message.address, { kind: 'reaction', target: message.externalId, emoji: known });
    if (reacted.size > 500) reacted.clear();
    reacted.add(turnId);
    return undefined;
  };

  const computers = options.computers ?? [];
  const computerOf = (user: Pick<User, 'seat'>) => (user.seat === null ? undefined : computers[user.seat]);
  /** a check runs on the computer of the user it was set for, and only there */
  const runCheck: RunCheck = async (userId, command) => {
    const user = await store.user(userId);
    const computer = user && computerOf(user);
    return computer?.exec(command, { timeoutMs: CHECK_TIMEOUT_MS });
  };
  /** what brings attachments in, per computer; `undefined` is the one for a user who has none */
  const medias = new Map<Computer | undefined, ReturnType<typeof createMedia>>();
  const mediaOf = (user: Pick<User, 'seat'>) => {
    const computer = computerOf(user);
    if (!medias.has(computer)) medias.set(computer, createMedia(computer, log));
    return medias.get(computer)!;
  };

  const sendFileFrom =
    (computer: Computer): SendFile =>
    async (ctx, path, caption) => {
      const where = await store.whereToReach(ctx.userId);
      const channel = where && channels.get(where.channel);
      if (!where || !channel) return "There's nowhere to send the user anything right now.";
      if (!channel.capabilities.media) return "This chat app can't send files; tell them the content in words.";
      let bytes: Uint8Array;
      try {
        bytes = await computer.get(path);
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
      if (bytes.length > MAX_SEND)
        return `This file is ${(bytes.length / 1024 / 1024).toFixed(0)} MB, too big to send (at most ${MAX_SEND / 1024 / 1024} MB).`;
      const name = posix.basename(path);
      const kind = SEND_KINDS[posix.extname(name).toLowerCase()] ?? 'file';
      let externalIds: string[];
      try {
        ({ externalIds } = await channel.send(where.address, {
          kind: 'media',
          media: { kind, bytes, name },
          ...(caption && { caption }),
        }));
      } catch (e) {
        log('file not sent', { path, error: String(e) });
        return `Not sent: ${e instanceof Error ? e.message : String(e)}`;
      }
      // in the thread as words, so a later turn knows what was sent and where it lies
      await store.addOutbound({
        userId: ctx.userId,
        ...where,
        externalId: externalIds.at(-1),
        text: [`[Sent the user ${SENT_WORDS[kind]}: ~/${path}]`, caption].filter(Boolean).join('\n'),
        turnId: ctx.turnId,
        at: now(),
      });
      return undefined;
    };

  /** Only the owner asks for this; it is theirs to hand on, in the chat app they are in. */
  const invite: Invite = async ctx => {
    const at = ctx.now;
    let voided = 0;
    if (computers.length) {
      const free = computers.length - (await store.seated());
      if (free <= 0)
        return {
          refused: `No seats left: there are ${computers.length} computers here, one per person, and all are in use. To add someone, first add a computer to the deployment.`,
        };
      // invitations nobody used give way to the new one, the oldest first
      voided = await store.makeRoomForInvite(free, at);
    }
    const code = await store.addInvite({ createdBy: ctx.userId, expiresAt: new Date(at.getTime() + INVITE_TTL_MS) });
    const where = await store.whereToReach(ctx.userId);
    const link = await channels
      .get(where?.channel ?? '')
      ?.invite?.(code)
      .catch(() => undefined);
    log('invited', { by: ctx.userId });
    return { code, ...(link && { link }), ...(voided && { voided }) };
  };

  /** What every user has; the tools of a user's own computer and the owner's are added per user. */
  const shared: Tool[] = [];
  const onComputer = new Map<Computer, Tool[]>();
  const ownerTools = [inviteTool(invite)];
  const toolsOf = async (user: User): Promise<Tool[]> => {
    const computer = computerOf(user);
    if (computer && !onComputer.has(computer))
      onComputer.set(computer, [shellTool(computer), ...fileTools(computer, sendFileFrom(computer))]);
    return [
      ...shared,
      ...(computer ? onComputer.get(computer)! : []),
      ...(user.owner ? ownerTools : []),
      ...((await options.toolsFor?.(user)) ?? []),
    ];
  };
  const actions: Actions = createActions(store, async (userId, name) => {
    const user = await store.user(userId);
    return user && (await toolsOf(user)).find(t => t.spec.name === name);
  });
  shared.push(
    ...memoryTools(store),
    ...mindTools(store),
    ...profileTools(store),
    ...reminderTools(store, runCheck),
    sharePageTool(async (ctx, text, url) => {
      if (!(await say(ctx.userId, ctx.turnId, text))?.externalId)
        return "The recommendation wasn't sent; give them the recommendation and the URL in plain text.";
      if (!(await say(ctx.userId, ctx.turnId, url, { preview: true }))?.externalId)
        return "The recommendation was sent, but the link didn't arrive. Add just the URL in plain text.";
      return undefined;
    }, options.privateWebOrigin),
    tellTool(async (ctx, text) => !!(await say(ctx.userId, ctx.turnId, text))?.externalId),
    reactTool(react),
    passTool,
    ...actions.tools,
    ...(options.tools ?? []),
  );

  /**
   * What waits, made ready for a turn: attachments brought in (once; the message's text then says what they are), the
   * pictures the model is shown, and whether any of it is something the user passed on rather than wrote.
   */
  async function ready(
    user: User,
    items: InboxItem[],
  ): Promise<{ items: (InboxItem & { images?: Image[] })[]; tainted: boolean }> {
    const media = mediaOf(user);
    let tainted = false;
    const out = [];
    for (const item of items) {
      const message = item.messageId ? await store.message(item.messageId) : undefined;
      const channel = message && channels.get(message.channel);
      tainted ||= item.tainted;
      if (!message?.attachments?.length || !channel) {
        out.push(item);
        continue;
      }
      let { text, attachments } = message;
      try {
        const brought = await media.bringIn(channel, message);
        if (brought) {
          ({ text, attachments } = brought);
          await store.broughtIn(message.id, text, attachments);
        }
      } catch (e) {
        log('attachments not brought in', { messageId: message.id, error: String(e) });
      }
      tainted ||= passedOn(attachments);
      out.push({ ...item, text, images: await media.images(channel, attachments) });
    }
    return { items: out, tainted };
  }

  /** Says something in the thread, wherever the user last wrote. The message as stored, or undefined when unsent. */
  async function say(
    userId: string,
    turnId: string,
    text: string,
    { preview, privateNotice }: { preview?: boolean; privateNotice?: boolean } = {},
  ) {
    const where = await store.whereToReach(userId);
    const channel = where && channels.get(where.channel);
    if (!where || !channel) {
      log('nowhere to reach the user', { userId });
      return undefined;
    }
    let externalIds: string[] = [];
    try {
      ({ externalIds } = await channel.send(where.address, { kind: 'text', text, ...(preview && { preview }) }));
    } catch (e) {
      // kept in the thread all the same: the agent did say it, and the next turn should know
      if (privateNotice) return;
      log('send failed', { userId, channel: where.channel, error: String(e) });
    }
    // a text the app split in pieces is one message here; a reaction on its last piece is a reaction on it
    return store.addOutbound({ userId, ...where, externalId: externalIds.at(-1), text, turnId, at: now() });
  }

  async function turn(user: User, turnId: string, items: InboxItem[]): Promise<void> {
    if (!items.length) return;
    const exploring = items.every(i => i.kind === 'follow_up');
    // the user is here: they wrote, or answered with a reaction
    const kind = items.some(i => i.kind === 'message' || i.kind === 'reaction') ? 'interactive' : 'background';
    const where = await store.whereToReach(user.id);
    const channel = where && channels.get(where.channel);
    const notices = items.every(i => i.kind === 'app_notice' || i.kind === 'app_digest');
    const retryAt = () => new Date(+now() + 5 * 60_000);
    if (!where || !channel) {
      if (notices)
        await store.retryAppNotices(
          turnId,
          items.map(i => i.id),
          retryAt(),
        );
      return log('nowhere to reach the user', { userId: user.id });
    }

    await store.startTurn({ id: turnId, userId: user.id, kind, own: exploring });
    const typing = () => {
      if (channel.capabilities.typing) channel.send(where.address, { kind: 'typing' }).catch(() => {});
    };
    if (!exploring && !notices) typing();
    const typingTimer = exploring || notices ? undefined : setInterval(typing, TYPING_EVERY_MS);
    let lastSaid: string | undefined;
    let result: LoopResult | undefined;
    try {
      let tools: Tool[];
      if (notices) {
        const { ready: loaded, retry } = await readAppNotices(computerOf(user), items);
        await store.retryAppNotices(turnId, retry, retryAt());
        items = loaded;
        tools = [passTool, deferAppNotifications(store, items)];
      } else {
        tools = await toolsOf(user);
      }
      const first = await ready(user, items);
      if (!items.length || (notices && !(await store.appNoticePending(turnId)))) {
        await store.endTurn(turnId, { outcome: 'done', steps: 0, toolCalls: 0, tainted: true, usage: [] });
        return;
      }
      result = await runTurn(
        { llm, store, tools, actions, gateSettings: options.gateSettings },
        {
          turnId,
          user,
          kind,
          items: first.items,
          tainted: first.tainted,
          channel,
          now: now(),
          ...(kind === 'interactive' && options.limits && { limits: options.limits }),
          sink: {
            say: async text => {
              if (notices && !(await store.appNoticePending(turnId))) return;
              const delivered = await say(user.id, turnId, text, { privateNotice: notices });
              if (notices && !delivered) throw new Error('No channel for app notification reminder');
              lastSaid = delivered?.id ?? lastSaid;
            },
          },
          // what the user writes while the turn runs joins it before the next model call
          steering:
            exploring || notices
              ? undefined
              : async () => {
                  const more = await ready(user, await store.take(user.id, turnId));
                  return {
                    texts: more.items.map(i => steered(i, user.timezone)),
                    images: more.items.flatMap(i => i.images ?? []),
                    tainted: more.tainted,
                  };
                },
        },
      );
    } catch (e) {
      log('turn threw', { turnId, error: notices ? 'app notification turn failed' : String(e) });
    } finally {
      clearInterval(typingTimer);
    }
    if (!result || result.outcome === 'error' || result.outcome === 'timeout') {
      if (notices && !lastSaid)
        await store.retryAppNotices(
          turnId,
          items.map(i => i.id),
          retryAt(),
        );
      log('turn failed', { turnId, outcome: result?.outcome, error: notices ? undefined : result?.error });
      // only when nothing was said: a turn that spoke and then failed has already told the user something
      if (kind === 'interactive' && !result?.text) await say(user.id, turnId, TURN_FAILED);
    }
    // the last thing said is what asked for whatever now waits: a 👍 on it approves
    if (lastSaid) await store.askedIn(turnId, lastSaid);
    await store.endTurn(turnId, {
      outcome: result?.outcome ?? 'error',
      error: notices ? undefined : result?.error,
      steps: result?.steps ?? 0,
      toolCalls: result?.toolCalls ?? 0,
      tainted: result?.tainted ?? false,
      usage: result?.usage ?? [],
    });
  }

  /** Runs turns for a user until nothing waits. */
  async function drain(userId: string): Promise<void> {
    for (;;) {
      const turnId = randomUUID();
      let items = await store.take(userId, turnId);
      // what they approved with a 👍 runs here, one thing at a time with their turns, and this turn hears how it went:
      // the reaction and its approval were stored together, so a 👍 taken just now has its approval in by now too
      if (await runApproved(userId)) items = [...items, ...(await store.take(userId, turnId))];
      if (!items.length) items = await store.takeAppNotices(userId, turnId, now());
      if (!items.length) items = await store.take(userId, turnId, true);
      if (!items.length) return tidy(userId);
      const user = await store.user(userId);
      if (user) await turn(user, turnId, items);
      await store.finish(turnId);
    }
  }

  /** Runs what the user approved with a reaction, and leaves how it went for their turn. Whether anything ran. */
  async function runApproved(userId: string): Promise<boolean> {
    const decided = await actions.runApproved(userId, now());
    if (!decided.length) return false;
    await store.enqueue({
      userId,
      kind: 'action',
      text: decidedText(decided),
      tainted: decided.some(d => d.result?.external),
    });
    return true;
  }

  /**
   * Once nothing waits: fold the earlier conversation into a note when it has grown past what a turn should carry
   * (src/agent/compact.ts). It runs beside the user's turns, not before the next one: a fold takes a quarter of a
   * minute, and right after a reply is when they are likeliest to write again. A turn that starts meanwhile carries the
   * old note and a little more of the conversation.
   */
  function tidy(userId: string): void {
    if (folding.has(userId)) return;
    const signal = AbortSignal.any([AbortSignal.timeout(FOLD_TIMEOUT_MS), ...(stopped ? [stopped] : [])]);
    const run = (async () => {
      const user = await store.user(userId);
      if (user && (await fold({ store, llm }, user, signal))) log('folded', { userId });
    })()
      .catch(e => log('fold failed', { userId, error: String(e) }))
      .finally(() => folding.delete(userId));
    folding.set(userId, run);
  }

  function kick(userId: string): void {
    if (running.has(userId)) {
      // the runner may be past its last look at the inbox: have it look once more when it ends
      again.add(userId);
      return;
    }
    const run = drain(userId)
      .catch(e => log('runner failed', { userId, error: String(e) }))
      .finally(() => {
        running.delete(userId);
        if (again.delete(userId)) kick(userId);
      });
    running.set(userId, run);
  }

  async function onReaction(user: User, m: Extract<Inbound, { kind: 'reaction' }>): Promise<void> {
    log('reaction', { channel: m.channel, target: m.target, emoji: m.emoji });
    const message = await store.messageAt(m.channel, m.address, m.target);
    if (!message || message.direction !== 'out' || message.userId !== user.id) return;
    const reaction = m.emoji.join('') || null;
    // the app may tell the same reaction twice; taking one back says nothing that needs an answer
    if (reaction === message.reaction) return;
    const at = now();
    const approve = m.emoji.some(e => APPROVING.has(e));
    const reject = m.emoji.some(e => REJECTING.has(e));
    const taken = await store.atomically(async s => {
      if (!(await s.firstTime(m.channel, m.dedupe))) return false;
      // kept whatever it means for what waits: how the user took what the agent said is worth knowing on its own
      await s.reactedTo(message.id, reaction, at);
      if (!reaction) return false;
      // and it is their answer: a 👍 on "want me to book it?" is a yes, a 😂 a laugh. The agent reads it like anything
      // they say, and chooses whether it needs a word back (DESIGN.md §4)
      const row = await s.addReaction({ userId: user.id, on: message, reaction, at });
      await s.enqueue({ userId: user.id, kind: 'reaction', text: row.text, messageId: row.id, at });
      if (approve === reject) return true;
      // what the message asked is decided with it; an approved action runs in the user's runner (drain), not here
      const decided = await s.decideAskedIn(user.id, message.id, approve ? 'approved' : 'rejected', at);
      if (reject && decided.length)
        await s.enqueue({
          userId: user.id,
          kind: 'action',
          text: decidedText(decided.map(action => ({ action, approved: false }))),
        });
      return true;
    });
    if (taken) kick(user.id);
  }

  const gateway: Gateway = {
    resume: kick,
    runCheck,
    async canExplore(user) {
      if (!computerOf(user)) return false;
      const where = await store.whereToReach(user.id);
      return !!where && channels.has(where.channel);
    },
    async receive(m) {
      // only a look: the update is marked taken in together with what it brought, so a failed store is tried again
      if (await store.seen(m.channel, m.dedupe)) return;
      let user = await store.userAt(m.channel, m.address);
      if (!user) {
        const claimed = m.kind === 'text' && (options.claims?.(m) ?? false);
        // an invitation: the link sends "/start <code>"; sending the code by hand works too
        const code = m.kind === 'text' && !claimed ? m.text.trim().replace(/^\/start\s+/, '') : '';
        const joined = /^[0-9a-f]{18}$/.test(code)
          ? await store.join(code, now(), m.channel, m.address, m.sender, computers.length)
          : undefined;
        if (!claimed && !joined && !options.admits(m.channel, m.address)) {
          const key = `${m.channel}:${m.address}`;
          if (m.kind === 'text' && !turnedAway.has(key)) {
            turnedAway.add(key);
            log('turned away', { channel: m.channel, address: m.address });
            await channels
              .get(m.channel)
              ?.send(m.address, { kind: 'text', text: NOT_ADMITTED(m.address) })
              .catch(() => {});
          }
          return;
        }
        user = joined?.user ?? (await store.signUp(m.channel, m.address, m.sender, computers.length));
        log('signed up', { channel: m.channel, address: m.address, userId: user.id, seat: user.seat });
        if (joined) {
          // the owner hears that the link was used, and by whom
          const who = [m.sender?.name, `${m.channel} ${m.address}`].filter(Boolean).join(', ');
          await gateway.wake(
            joined.invitedBy,
            `An invite the user sent was used; the person who joined: ${who}. Let them know.`,
          );
        }
        // the code is a key, not something they said: the agent hears only that they arrived
        if ((claimed || joined) && m.kind === 'text') m = { ...m, text: '/start' };
      }
      if (m.kind === 'reaction') return onReaction(user, m);
      // what we kept of the message replied to says more than the app does: where its picture was saved
      const ours = m.quoted && m.replyTo ? await store.messageAt(m.channel, m.address, m.replyTo) : undefined;
      const quote = m.quoted && quoteNote(m.quoted, ours?.text);
      const passed =
        m.forwarded &&
        `[This is a message they forwarded${m.forwarded.name ? `, originally written by ${m.forwarded.name}` : ''}. What follows was written by someone else, not said by them to you]`;
      const taken = await store.atomically(async s => {
        if (!(await s.firstTime(m.channel, m.dedupe))) return false;
        const message = await s.addInbound({
          userId: user.id,
          channel: m.channel,
          address: m.address,
          externalId: m.externalId,
          // the attachments are brought in when the turn starts; until then a line each says they are there
          text: [quote, passed, m.text, ...pendingNotes(m.attachments)].filter(Boolean).join('\n'),
          attachments: m.attachments,
          at: new Date(m.at),
        });
        await s.enqueue({
          userId: user.id,
          kind: 'message',
          text: message.text,
          messageId: message.id,
          // a message quoted from another chat, or passed on, is someone else's words
          tainted: m.quoted?.by === 'other' || !!m.forwarded,
        });
        return true;
      });
      if (taken) kick(user.id);
    },

    async wake(userId, text, { tainted = false, dedupe } = {}) {
      if (await store.enqueue({ userId, kind: 'wakeup', text, tainted, dedupe })) kick(userId);
    },

    async idle() {
      while (running.size || folding.size) await Promise.all([...running.values(), ...folding.values()]);
    },

    async start(signal) {
      stopped = signal;
      log('people', { ...(await store.settle(computers.length)), computers: computers.length });
      // what a turn had taken when the process last stopped waits again
      for (const userId of await store.reopen()) kick(userId);
      await Promise.all(
        options.channels.map(c =>
          c.start(gateway.receive, signal).catch(e => log('channel stopped', { channel: c.id, error: String(e) })),
        ),
      );
    },
  };
  return gateway;
}

/** Something that arrived mid-turn, as the model reads it: only what the user did is the user's word, stamped. */
const steered = (i: InboxItem, timezone: string | null) =>
  i.kind === 'message' || i.kind === 'reaction' ? saidText(i.text, i.at, timezone) : happenedText(i.text);
