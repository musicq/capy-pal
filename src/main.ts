/** The server: the gateway with every configured chat app, and the scheduler. `pnpm start`. */
import { randomBytes } from 'node:crypto';
import { createLlm } from './agent/llm.ts';
import { createWeb } from './agent/web.ts';
import { webTools } from './agent/builtin/web.ts';
import type { Channel } from './channel.ts';
import { createTelegram, TELEGRAM } from './channels/telegram.ts';
import { createComputer } from './computer.ts';
import { createGoogleConnector } from './connect/account.ts';
import { createPhoneConnector } from './connect/iphone.ts';
import { createPhoneStore } from './store/iphone.ts';
import { createGoogle } from './connect/google.ts';
import { loadConfig, log } from './config.ts';
import { createGateway, type Gateway } from './gateway/gateway.ts';
import { createScheduler } from './gateway/scheduler.ts';
import { openDb } from './store/db.ts';
import { createStore } from './store/index.ts';
import { networksOf, startWeb } from './web.ts';

const config = loadConfig();
const telegram = config.telegram && createTelegram({ token: config.telegram.token, log });
const channels: Channel[] = telegram ? [telegram] : [];
if (!channels.length) {
  console.error(
    'No chat app is configured. Set TELEGRAM_BOT_TOKEN (see .env.example), or try it in the terminal with pnpm chat.',
  );
  process.exit(1);
}

const computers = config.computers.map(createComputer);
const { db, close } = await openDb({ url: config.databaseUrl, dataDir: config.dataDir, computers });
const store = createStore(db);
const allow = new Set(config.telegram?.allow ?? []);
for (const [i, computer] of computers.entries()) {
  const down = await computer.health();
  if (down) log('a computer is not answering; shell commands on it will fail until it does', { seat: i, error: down });
}

/**
 * A deployment nobody has used yet has no owner. Whoever sends this code to the bot becomes it; the code works once
 * and is gone. With an allow list, or once someone is in, there is no code.
 */
let pairing = !allow.size && !(await store.hasUsers()) ? randomBytes(6).toString('hex') : undefined;

// the accounts users connect; each call is for one user, on their own computer
const google =
  config.google &&
  createGoogleConnector({
    store,
    google: createGoogle({ ...config.google, redirectUri: `${config.web.publicUrl}/oauth/google/callback` }),
    publicUrl: config.web.publicUrl,
    computerOf: async userId => {
      const seat = (await store.user(userId))?.seat;
      return seat === null || seat === undefined ? undefined : computers[seat];
    },
    wake: (userId, text, options) => gateway.wake(userId, text, options),
    log,
  });

const iphone = createPhoneConnector(
  createPhoneStore(db, computers),
  config.web.publicUrl,
  userId => gateway.resume(userId),
  log,
);

const llm = createLlm();
const gateway: Gateway = createGateway({
  store,
  llm,
  channels,
  computers,
  privateWebOrigin: config.web.publicUrl,
  tools: config.deepseekKey ? webTools(createWeb({ apiKey: config.deepseekKey })) : [],
  toolsFor: async user => [...((await google?.tools(user)) ?? []), ...(await iphone.tools(user.id))],
  admits: (channel, address) => channel === TELEGRAM && (allow.has('*') || allow.has(address)),
  claims: m => {
    if (!pairing || m.kind !== 'text' || m.channel !== TELEGRAM) return false;
    // the link sends "/start <code>"; typing the code by hand works too
    if (![pairing, `/start ${pairing}`].includes(m.text.trim())) return false;
    pairing = undefined;
    return true;
  },
  log,
});

const stop = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop.abort());
createScheduler({ store, gateway, log }).start(stop.signal);
if (google || new URL(config.web.publicUrl).protocol === 'https:') {
  // Keep the phone and OAuth endpoints outside every agent computer's reach.
  const seats = await networksOf(
    config.computers.map(c => c.url),
    log,
  );
  await startWeb(
    {
      port: config.web.port,
      handlers: [iphone.http, ...(google ? [google.http] : [])],
      refuses: address => seats.check(address),
      log,
    },
    stop.signal,
  );
  log('web', { port: config.web.port, publicUrl: config.web.publicUrl });
}
google?.start(stop.signal);
log('started', {
  channels: channels.map(c => c.id),
  database: config.databaseUrl ? 'postgres' : config.dataDir,
  computers: config.computers.map(c => c.url),
});
if (telegram) {
  const me = await telegram.me().catch(e => log('telegram did not accept the token', { error: String(e) }));
  if (me && pairing) {
    console.error(
      `\nNo owner yet. Open this link in Telegram and tap Start, and this assistant is yours:\n  https://t.me/${me.username}?start=${pairing}\n`,
    );
  } else if (me) log('telegram bot', { username: me.username });
}
await gateway.start(stop.signal);
// let a turn in flight finish what it is saying
await google?.idle();
await gateway.idle();
await close();
