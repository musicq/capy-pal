/**
 * `pnpm onboard`: the first run for whoever deploys this. It asks for what only they can get (the model's key, the
 * bot's token) and checks each with the service that issued it, makes the computers' tokens, writes `.env`, then
 * starts everything with Docker and prints the link that makes the assistant theirs. Run it again any time: Enter keeps
 * what `.env` already has, and each value is checked again. (Not `pnpm setup`: that is pnpm's own command.)
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { styleText } from 'node:util';

export interface Io {
  /** one answer, trimmed; a secret one is not shown as it is typed */
  ask(question: string, secret?: boolean): Promise<string>;
  say(text: string): void;
  /** a command in the project folder; `live` shows its output as it runs instead of collecting it */
  run(command: string, args: string[], live?: boolean): Promise<{ code: number; out: string }>;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
}

/** whether a value works; a check that couldn't reach the service lets the value through with a note */
export type Verdict = { ok: true; note?: string } | { ok: false; why: string };

const LINE = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=(.*)$/;

/** `.env`'s values. A later line for the same name wins, as it does when Node and Compose read the file. */
export function parseEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (!m) continue;
    const raw = m[2]!.trim();
    const quoted = /^(["'])(.*)\1$/.exec(raw);
    values[m[1]!] = quoted ? quoted[2]! : raw.replace(/\s+#.*$/, '');
  }
  return values;
}

/** `text` with these values set: a name's first line takes the new value and its later lines go; new names go last */
export function setEnv(text: string, values: Record<string, string>): string {
  const out: string[] = [];
  const done = new Set<string>();
  for (const line of text.split('\n')) {
    const name = LINE.exec(line)?.[1];
    if (name === undefined || !(name in values)) out.push(line);
    else if (!done.has(name)) {
      out.push(`${name}=${values[name]}`);
      done.add(name);
    }
  }
  const added = Object.keys(values).filter(name => !done.has(name));
  if (!added.length) return out.join('\n');
  while (out.at(-1) === '') out.pop();
  return [...out, ...added.map(name => `${name}=${values[name]}`), ''].join('\n');
}

export async function checkDeepseek(key: string, http: typeof fetch): Promise<Verdict> {
  let res: Response;
  try {
    res = await http('https://api.deepseek.com/user/balance', {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { ok: true, note: `Couldn't reach DeepSeek to check the key (${String(e)}), so it is saved unchecked.` };
  }
  if (res.status === 401) return { ok: false, why: "DeepSeek doesn't accept this key." };
  if (!res.ok) return { ok: true, note: `DeepSeek answered ${res.status}, so the key is saved unchecked.` };
  const body = (await res.json().catch(() => ({}))) as {
    is_available?: boolean;
    balance_infos?: { currency?: string; total_balance?: string }[];
  };
  const balance = (body.balance_infos ?? []).map(b => `${b.total_balance} ${b.currency}`).join(', ');
  if (body.is_available === false) {
    return {
      ok: true,
      note: `The key works, but the account has nothing to spend${balance ? ` (${balance})` : ''}. Top it up at https://platform.deepseek.com before you chat.`,
    };
  }
  return { ok: true, note: `DeepSeek accepts the key${balance ? `; balance ${balance}` : ''}.` };
}

export async function checkTelegram(token: string, http: typeof fetch): Promise<Verdict> {
  if (!/^\d+:\S+$/.test(token)) {
    return { ok: false, why: 'A bot token looks like 123456789:AAE…: digits, a colon, then letters.' };
  }
  const call = async (method: string) => {
    const res = await http(`https://api.telegram.org/bot${token}/${method}`, { signal: AbortSignal.timeout(15_000) });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: { username?: string; url?: string } };
    return { status: res.status, body };
  };
  let me: Awaited<ReturnType<typeof call>>;
  try {
    me = await call('getMe');
  } catch (e) {
    return { ok: true, note: `Couldn't reach Telegram to check the token (${String(e)}), so it is saved unchecked.` };
  }
  if (me.status === 401 || me.status === 404) {
    return {
      ok: false,
      why: "Telegram doesn't accept this token. Copy it again from @BotFather: /mybots, your bot, API Token.",
    };
  }
  if (!me.body.ok) return { ok: true, note: `Telegram answered ${me.status}, so the token is saved unchecked.` };
  const note = `This is the bot @${me.body.result?.username}.`;
  // Telegram hands a bot's messages either to a webhook or to whoever polls, and this assistant polls
  const hook = (await call('getWebhookInfo').catch(() => undefined))?.body.result?.url;
  return hook
    ? {
        ok: true,
        note: `${note} But it has a webhook set (${hook}), so this assistant won't get its messages: remove it (deleteWebhook), or make a new bot for this.`,
      }
    : { ok: true, note };
}

export type Start = { link: string } | { owned: string } | { refused: true };

/**
 * What the assistant's log says about its latest start: the one-time link that makes it someone's (main.ts prints it
 * while nobody uses it yet), a bot that already has its people, or a token Telegram refused.
 */
export function readStart(logs: string): Start | undefined {
  const last = (re: RegExp) => [...logs.matchAll(re)].at(-1);
  const found = [
    last(/https:\/\/t\.me\/([^\s?]+)\?start=[0-9a-f]+/g),
    last(/telegram bot \{"username":"([^"]+)"/g),
    last(/telegram did not accept the token/g),
  ];
  const latest = found.reduce((a, b) => (b && (!a || b.index > a.index) ? b : a));
  if (!latest) return undefined;
  if (latest === found[2]) return { refused: true };
  if (latest === found[1]) return { owned: latest[1]! };
  // the link works once: someone who signed up after it was printed has used it
  return logs.slice(latest.index).includes('signed up') ? { owned: latest[1]! } : { link: latest[0] };
}

const heading = (text: string) => `\n${styleText('bold', text)}`;
const good = (text: string) => `${styleText('green', '✓')} ${text}`;
const bad = (text: string) => `${styleText('red', '✗')} ${text}`;

/** Asks until the value passes its check. Enter keeps the current one, unless that is the one that just failed. */
async function askChecked(
  io: Io,
  label: string,
  current: string | undefined,
  check: (value: string) => Promise<Verdict>,
): Promise<string> {
  for (;;) {
    const value = (await io.ask(current ? `${label} (Enter keeps the one in .env): ` : `${label}: `, true)) || current;
    if (!value) {
      io.say(bad('This one is needed.'));
      continue;
    }
    const verdict = await check(value);
    if (verdict.ok) {
      io.say(good(verdict.note ?? 'OK.'));
      return value;
    }
    io.say(bad(verdict.why));
    if (value === current) current = undefined;
  }
}

async function dockerProblem(io: Io): Promise<string | undefined> {
  if ((await io.run('docker', ['compose', 'version'])).code) {
    return 'Docker with Compose v2 is not installed: https://docs.docker.com/get-docker/';
  }
  if ((await io.run('docker', ['info', '--format', '{{.ServerVersion}}'])).code) {
    return 'Docker is installed but not running: start Docker Desktop, or the docker service.';
  }
  return undefined;
}

/** The whole first run. Resolves whether the assistant ended up running. */
export async function onboard(root: string, io: Io): Promise<boolean> {
  const { say } = io;
  const path = join(root, '.env');
  const existing = await readFile(path, 'utf8').catch(() => undefined);
  const text = existing ?? (await readFile(join(root, '.env.example'), 'utf8').catch(() => ''));
  const env = parseEnv(text);
  const set: Record<string, string> = {};

  say(
    existing
      ? 'Checking .env. Press Enter to keep what it already has.'
      : 'Making .env, from .env.example. Keys and tokens are not shown as you type or paste them.',
  );
  const docker = await dockerProblem(io);
  if (docker) say(bad(`${docker} You can still fill in .env now and start it afterwards.`));

  say(heading('1. The model'));
  say(
    'Capy runs on DeepSeek. Make a key at https://platform.deepseek.com/api_keys; web search and page reading use it too.',
  );
  set.DEEPSEEK_API_KEY = await askChecked(io, 'DeepSeek API key', env.DEEPSEEK_API_KEY, key =>
    checkDeepseek(key, io.fetch),
  );

  say(heading('2. The Telegram bot'));
  say('In Telegram, message @BotFather, send /newbot and follow its prompts. At the end it gives you a token.');
  set.TELEGRAM_BOT_TOKEN = await askChecked(io, 'Bot token', env.TELEGRAM_BOT_TOKEN, token =>
    checkTelegram(token, io.fetch),
  );

  // compose.yaml names each computer's token, so a computer added there gets one here too
  const compose = await readFile(join(root, 'compose.yaml'), 'utf8').catch(() => '');
  const seats = [...new Set([...compose.matchAll(/COMPUTER_TOKEN_(\d+)/g)].map(m => Number(m[1])))].toSorted(
    (a, b) => a - b,
  );
  const made = seats.filter(n => !env[`COMPUTER_TOKEN_${n}`]);
  for (const n of made) set[`COMPUTER_TOKEN_${n}`] = randomBytes(24).toString('hex');
  say(heading('3. The computers'));
  say(
    made.length
      ? good(
          `Made a token for ${made.map(n => `computer-${n}`).join(' and ')}. Each person gets a computer of their own.`,
        )
      : good(`All ${seats.length} computers already have their tokens.`),
  );

  say(heading('4. Google accounts (optional)'));
  say(
    'Lets each person connect their own Gmail, Calendar, Drive, Contacts and Tasks. It needs an OAuth client you make at Google first: README → Connect a Google account.',
  );
  const hasGoogle = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  for (;;) {
    const id = await io.ask(`Google client ID (Enter ${hasGoogle ? 'keeps the one in .env' : 'skips this'}): `);
    if (!id) break;
    if (!id.endsWith('.apps.googleusercontent.com')) {
      say(bad('A client ID ends in .apps.googleusercontent.com.'));
      continue;
    }
    set.GOOGLE_CLIENT_ID = id;
    let secret = '';
    while (!secret) secret = await io.ask('Google client secret: ', true);
    set.GOOGLE_CLIENT_SECRET = secret;
    const current = env.PUBLIC_URL || 'http://localhost:8788';
    for (;;) {
      const url =
        (await io.ask(`The address a browser reaches this assistant at (Enter keeps ${current}): `)) || current;
      if (/^https?:\/\/[^/\s]+$/.test(url.replace(/\/+$/, ''))) {
        set.PUBLIC_URL = url.replace(/\/+$/, '');
        break;
      }
      say(bad('Like https://capy.example.com: http or https and a host, no path.'));
    }
    say(`At Google, the client's authorized redirect URI must be exactly ${set.PUBLIC_URL}/oauth/google/callback`);
    break;
  }

  const next = setEnv(text, set);
  if (next !== existing) await writeFile(path, next, { mode: 0o600 });
  // it holds the keys: only this account reads it
  await chmod(path, 0o600);
  say(good(`Saved ${path}`));

  say(heading('5. Start'));
  if (docker) {
    say(`${docker} Once it is, run docker compose up -d, or this again.`);
    return false;
  }
  const go = await io.ask(
    'Start it now with Docker? The first time builds the images, which takes a few minutes: the computer image downloads a speech model of about 460 MB. [Y/n] ',
  );
  if (/^n/i.test(go)) {
    say(
      'When you are ready: docker compose up -d. Then docker compose logs assistant shows the link that makes it yours.',
    );
    return true;
  }
  if ((await io.run('docker', ['compose', 'up', '-d', '--build'], true)).code) {
    say(bad('docker compose up failed; what it said is above.'));
    return false;
  }
  say('Waiting for the assistant to start…');
  for (let waited = 0; waited < 120_000; waited += 2_000) {
    const start = readStart((await io.run('docker', ['compose', 'logs', '--no-log-prefix', 'assistant'])).out);
    if (start && 'refused' in start) {
      say(bad('The assistant started, but Telegram refused its bot token. Run this again to enter it anew.'));
      return false;
    }
    if (start && 'owned' in start) {
      say(good(`It's running. It already has its people: message @${start.owned} in Telegram.`));
      return true;
    }
    if (start) {
      say(good("It's running. Open this link in Telegram and tap Start, and the assistant is yours:"));
      say(`\n  ${start.link}\n`);
      say(
        'It works once. Then tell it which city you are in, so it knows your time of day. To let someone else in, tell it "Invite my partner" (or whoever it is), and it gives you a one-time link to send them.',
      );
      say('What it is doing: docker compose logs -f assistant');
      return true;
    }
    await io.sleep(2_000);
  }
  say(bad("The assistant hasn't said it is ready after two minutes. See what it says: docker compose logs assistant"));
  return false;
}

/** A visible question, through readline: editing, Ctrl-C and Ctrl-D work as in any prompt. */
async function visible(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => {
    process.stdout.write('\n');
    process.exit(130);
  });
  try {
    return await new Promise<string>((resolve, reject) => {
      rl.once('close', () => reject(new Error('input ended')));
      rl.question(question).then(resolve, reject);
    });
  } finally {
    rl.close();
  }
}

/** A secret one, read key by key with nothing echoed. */
function hidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  // raw before the question shows, so nothing typed right after it can be echoed
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  stdout.write(question);
  return new Promise((resolve, reject) => {
    let typed = '';
    const finish = (error?: Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error);
      else resolve(typed);
    };
    const onData = (chunk: string) => {
      // arrow keys, and the marks some terminals put around a paste, are not part of what was typed
      // oxlint-disable-next-line no-control-regex
      for (const ch of chunk.replace(/\u001b\[[0-9;]*[~A-Za-z]/g, '')) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') {
          finish();
          process.exit(130);
        }
        if (ch === '\u0004') return finish(new Error('input ended'));
        if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
        else if (ch >= ' ') typed += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function terminal(root: string): Io {
  // piped answers (a script, a test) are read line by line through one reader for the whole run
  const piped = process.stdin.isTTY ? undefined : createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  return {
    async ask(question, secret) {
      if (!piped) return (await (secret ? hidden(question) : visible(question))).trim();
      process.stdout.write(question);
      const line = await piped.next();
      if (line.done) throw new Error('input ended');
      process.stdout.write('\n');
      return line.value.trim();
    },
    say: text => void process.stdout.write(`${text}\n`),
    run: (command, args, live) =>
      new Promise(resolve => {
        const child = spawn(command, args, { cwd: root, stdio: live ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
        child.stderr?.setEncoding('utf8').on('data', (d: string) => (out += d));
        // the command isn't there at all
        child.on('error', e => resolve({ code: 127, out: String(e) }));
        child.on('close', code => resolve({ code: code ?? 1, out }));
      }),
    fetch,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const running = await onboard(root, terminal(root)).catch((e: unknown) => {
    console.error(`\nStopped: ${e instanceof Error ? e.message : String(e)}.`);
    return false;
  });
  process.exit(running ? 0 : 1);
}
