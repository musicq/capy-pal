import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { createLlm } from '../src/agent/llm.ts';
import type { Limits } from '../src/agent/loop.ts';
import type { Tool } from '../src/agent/tools.ts';
import type { Capabilities, Channel, Inbound, Outbound } from '../src/channel.ts';
import type { Computer } from '../src/computer.ts';
import { createGateway } from '../src/gateway/gateway.ts';
import { createScheduler } from '../src/gateway/scheduler.ts';
import type { OpenDb } from '../src/store/db.ts';
import { createStore, type User } from '../src/store/index.ts';
import * as schema from '../src/store/schema.ts';

export { fauxToolCall };

/**
 * A model that answers from a script; `requests` keeps what each call was sent. A call with nothing queued fails like
 * a provider error.
 */
export function scriptedModel() {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'scripted', reasoning: true }] });
  const requests: TranscriptContext[] = [];
  const script = (steps: FauxResponseStep[]) =>
    faux.appendResponses(
      steps.map(step => (context, options, state, model) => {
        requests.push(structuredClone(context));
        return typeof step === 'function' ? step(context, options, state, model) : step;
      }),
    );
  const route = { provider: 'faux', model: 'scripted', thinking: 'off' as const };
  const llm = createLlm({
    providers: [faux.provider],
    routes: { interactive: route, background: route, triage: route, summary: route },
  });
  return { llm, requests, script, pending: () => faux.getPendingResponseCount() };
}

export const calls = (...c: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(c, { stopReason: 'toolUse' });
export const answer = (text: string) => fauxAssistantMessage(fauxText(text));

/** Everything a request held, as one string to look into. */
export const sent = (ctx: TranscriptContext) => JSON.stringify(ctx);

/** The text of the last user message in a request: what the turn opened with, or what came in during it. */
export function lastSaid(ctx: TranscriptContext): string {
  const last = ctx.messages.findLast(m => m.role === 'user');
  if (!last) return '';
  return typeof last.content === 'string'
    ? last.content
    : last.content.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('');
}

/** The text of every tool result the model was sent in a request. */
export function toolResultsIn(ctx: TranscriptContext): string[] {
  return ctx.messages.flatMap(m =>
    m.role === 'toolResult' ? m.content.flatMap(c => (c.type === 'text' ? [c.text] : [])) : [],
  );
}

/** A chat app that records what it is sent and lets a test write in. */
export function fakeChannel(id = 'fake', capabilities: Partial<Capabilities> = {}) {
  const out: { address: string; out: Outbound; externalIds: string[] }[] = [];
  let n = 0;
  let receive: ((m: Inbound) => Promise<void>) | undefined;
  const channel: Channel = {
    id,
    capabilities: { reactions: 'any', typing: true, media: false, maxText: 4096, ...capabilities },
    async start(r, signal) {
      receive = r;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
    async send(address, o) {
      const externalIds = o.kind === 'text' ? [`${id}-out-${++n}`] : [];
      out.push({ address, out: o, externalIds });
      return { externalIds };
    },
  };
  return {
    channel,
    out,
    /** the texts sent, in order */
    texts: () => out.flatMap(o => (o.out.kind === 'text' ? [o.out.text] : [])),
    reactions: () => out.flatMap(o => (o.out.kind === 'reaction' ? [o.out] : [])),
    /** the app's id of the last text sent */
    lastId: () => out.findLast(o => o.out.kind === 'text')?.externalIds.at(-1),
    async write(text: string, address = 'u1') {
      const externalId = `${id}-in-${++n}`;
      await receive!({ kind: 'text', channel: id, address, dedupe: externalId, at: Date.now(), externalId, text });
      return externalId;
    },
    async react(target: string, emoji: string, address = 'u1') {
      await receive!({
        kind: 'reaction',
        channel: id,
        address,
        dedupe: `r-${++n}`,
        at: Date.now(),
        target,
        emoji: [emoji],
      });
    },
    raw: (m: Inbound) => receive!(m),
    started: () => !!receive,
  };
}

export interface AppOptions {
  tools?: Tool[];
  admits?: (channel: string, address: string) => boolean;
  claims?: (m: Inbound) => boolean;
  /** one computer: the first user's */
  computer?: Computer;
  computers?: Computer[];
  toolsFor?: (user: User) => Promise<Tool[]>;
  channels?: ReturnType<typeof fakeChannel>[];
  now?: () => Date;
  limits?: Limits;
}

/**
 * A fresh in-memory database, migrated. Each is a copy of one migrated once per test file: migrating takes most of a
 * second, a copy a third of that. `openDb` itself is what household.test.ts opens.
 */
let template: Promise<PGlite> | undefined;
export async function freshDb(): Promise<OpenDb> {
  template ??= (async () => {
    const lite = new PGlite();
    await migrate(drizzle(lite, { schema }), { migrationsFolder: new URL('../drizzle', import.meta.url).pathname });
    return lite;
  })();
  const lite = (await (await template).clone()) as PGlite;
  return { db: drizzle(lite, { schema }), close: () => lite.close() };
}

/** The whole core on an in-memory database, a scripted model and a fake chat app. */
export async function startApp(options: AppOptions = {}) {
  const { db, close } = await freshDb();
  const store = createStore(db);
  const model = scriptedModel();
  const chat = options.channels?.[0] ?? fakeChannel();
  const logs: string[] = [];
  const gateway = createGateway({
    store,
    llm: model.llm,
    channels: (options.channels ?? [chat]).map(c => c.channel),
    admits: options.admits ?? (() => true),
    claims: options.claims,
    computers: options.computers ?? (options.computer ? [options.computer] : []),
    tools: options.tools,
    toolsFor: options.toolsFor,
    now: options.now,
    limits: options.limits,
    log: (line, detail) => logs.push(`${line} ${JSON.stringify(detail ?? '')}`),
  });
  const scheduler = createScheduler({ store, gateway, now: options.now });
  const stop = new AbortController();
  const started = gateway.start(stop.signal);
  // the channels get their `receive` a little after start is called
  const all = options.channels ?? [chat];
  while (!all.every(c => c.started())) await new Promise(resolve => setTimeout(resolve, 5));
  return {
    db,
    store,
    model,
    chat,
    gateway,
    scheduler,
    logs,
    async stop() {
      await gateway.idle();
      stop.abort();
      await started;
      await close();
    },
  };
}

export type App = Awaited<ReturnType<typeof startApp>>;
