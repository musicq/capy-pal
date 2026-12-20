import { mkdtemp, readFile, rm, stat, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDeepseek, checkTelegram, onboard, parseEnv, readStart, setEnv, type Io } from '../src/onboard.ts';

const TOKEN = '123456:AAE-test_token';
const LINK = 'https://t.me/capy_test_bot?start=0123456789ab';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** DeepSeek and Telegram as they answer a good key and token */
function services(overrides: Record<string, () => Response> = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    for (const [part, answer] of Object.entries(overrides)) if (url.includes(part)) return answer();
    if (url.endsWith('/user/balance')) {
      return json(200, { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '42.00' }] });
    }
    if (url.endsWith('/getMe')) return json(200, { ok: true, result: { username: 'capy_test_bot' } });
    if (url.endsWith('/getWebhookInfo')) return json(200, { ok: true, result: { url: '' } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
}

/** a scripted person at the terminal, and a Docker that answers as told */
function person(answers: string[], options: { fetch?: typeof fetch; logs?: string[]; docker?: boolean } = {}) {
  const said: string[] = [];
  const asked: { question: string; secret: boolean }[] = [];
  const ran: string[] = [];
  const logs = [...(options.logs ?? [LINK])];
  const io: Io = {
    async ask(question, secret) {
      asked.push({ question, secret: !!secret });
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`no answer left for: ${question}`);
      return answer;
    },
    say: text => void said.push(text),
    async run(command, args) {
      const line = [command, ...args].join(' ');
      ran.push(line);
      if (options.docker === false) return { code: 127, out: 'Error: spawn docker ENOENT' };
      if (line.includes('compose logs')) return { code: 0, out: logs.length > 1 ? logs.shift()! : (logs[0] ?? '') };
      return { code: 0, out: '' };
    },
    fetch: options.fetch ?? services(),
    sleep: async () => {},
  };
  return { io, said, asked, ran, output: () => said.join('\n') };
}

describe('.env', () => {
  it('reads values as Node does: the later line wins, quotes and inline comments are not part of them', () => {
    expect(parseEnv('# a note\nA=1\nB="two words"\nC=x # why\nA=2\nexport D=4\n')).toEqual({
      A: '2',
      B: 'two words',
      C: 'x',
      D: '4',
    });
  });

  it('sets values in place, drops later lines for the same name, and adds new ones at the end', () => {
    const text = '# the model\nDEEPSEEK_API_KEY=\n\nCOMPUTER_TOKEN_1=\nCOMPUTER_TOKEN_1=old\nOTHER=kept\n';
    expect(setEnv(text, { DEEPSEEK_API_KEY: 'sk-1', COMPUTER_TOKEN_1: 'a', NEW: 'b' })).toBe(
      '# the model\nDEEPSEEK_API_KEY=sk-1\n\nCOMPUTER_TOKEN_1=a\nOTHER=kept\nNEW=b\n',
    );
    expect(setEnv(text, {})).toBe(text);
  });
});

describe('checks', () => {
  it("tells a key DeepSeek refuses from one it couldn't check", async () => {
    expect(await checkDeepseek('sk-x', services({ balance: () => json(401, {}) }))).toMatchObject({ ok: false });
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await checkDeepseek('sk-x', down)).toMatchObject({ ok: true, note: expect.stringContaining('unchecked') });
    const empty = services({ balance: () => json(200, { is_available: false, balance_infos: [] }) });
    expect(await checkDeepseek('sk-x', empty)).toMatchObject({ ok: true, note: expect.stringContaining('Top it up') });
  });

  it('names the bot, and says so when a webhook would take its messages', async () => {
    expect(await checkTelegram('not a token', services())).toMatchObject({ ok: false });
    expect(await checkTelegram(TOKEN, services({ getMe: () => json(401, { ok: false }) }))).toMatchObject({
      ok: false,
    });
    expect(await checkTelegram(TOKEN, services())).toEqual({ ok: true, note: 'This is the bot @capy_test_bot.' });
    const hooked = services({ getWebhookInfo: () => json(200, { ok: true, result: { url: 'https://elsewhere' } }) });
    expect(await checkTelegram(TOKEN, hooked)).toMatchObject({ note: expect.stringContaining('deleteWebhook') });
  });

  it("reads the assistant's start from its log", () => {
    const linked = `2026-12-20T01:00:00Z started {}\n\nNo owner yet. Open this link…:\n  ${LINK}\n`;
    expect(readStart('2026-12-20T01:00:00Z started {}\n')).toBeUndefined();
    expect(readStart(linked)).toEqual({ link: LINK });
    // the link was used: the log goes on with someone signing up
    expect(readStart(`${linked}2026-12-20T01:01:00Z signed up {"userId":1}\n`)).toEqual({ owned: 'capy_test_bot' });
    expect(readStart('x telegram bot {"username":"capy_test_bot"}\n')).toEqual({ owned: 'capy_test_bot' });
    // a restart after the token changed: only the latest start counts
    expect(readStart(`${linked}y telegram did not accept the token {}\n`)).toEqual({ refused: true });
  });
});

describe('pnpm onboard', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'onboard-'));
    await copyFile('.env.example', join(root, '.env.example'));
    await copyFile('compose.yaml', join(root, 'compose.yaml'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('makes .env from the example, starts everything, and gives the owner link', async () => {
    const p = person(['sk-good', TOKEN, '', '']);
    expect(await onboard(root, p.io)).toBe(true);

    const text = await readFile(join(root, '.env'), 'utf8');
    const env = parseEnv(text);
    expect(env.DEEPSEEK_API_KEY).toBe('sk-good');
    expect(env.TELEGRAM_BOT_TOKEN).toBe(TOKEN);
    expect(env.COMPUTER_TOKEN_1).toMatch(/^[0-9a-f]{48}$/);
    expect(env.COMPUTER_TOKEN_2).toMatch(/^[0-9a-f]{48}$/);
    expect(env.COMPUTER_TOKEN_1).not.toBe(env.COMPUTER_TOKEN_2);
    // the example's notes stay
    expect(text).toContain('# The model.');
    expect((await stat(join(root, '.env'))).mode & 0o777).toBe(0o600);

    // keys and tokens are never echoed; the rest is asked in the open
    expect(p.asked.map(a => a.secret)).toEqual([true, true, false, false]);
    expect(p.ran).toContain('docker compose up -d --build');
    expect(p.output()).toContain(LINK);
    expect(p.output()).not.toContain('sk-good');
  });

  it('asks again for a key DeepSeek refuses, and keeps what .env has on Enter', async () => {
    await writeFile(join(root, '.env'), 'DEEPSEEK_API_KEY=sk-old\nTELEGRAM_BOT_TOKEN=123:kept\nCOMPUTER_TOKEN_1=one\n');
    const fetch = services({
      balance: () => json(401, {}),
    });
    let tries = 0;
    const counting = (async (input: string | URL | Request, init?: RequestInit) => {
      // the old key is refused, the new one accepted
      if (String(input).endsWith('/user/balance') && ++tries > 1) return services()(input, init);
      return fetch(input, init);
    }) as typeof fetch;
    const p = person(['', 'sk-new', '', '', 'n'], { fetch: counting });
    expect(await onboard(root, p.io)).toBe(true);

    expect(p.asked[0]!.question).toContain('Enter keeps');
    // once the one in .env failed, Enter no longer offers it
    expect(p.asked[1]!.question).not.toContain('Enter keeps');
    const env = parseEnv(await readFile(join(root, '.env'), 'utf8'));
    expect(env).toMatchObject({ DEEPSEEK_API_KEY: 'sk-new', TELEGRAM_BOT_TOKEN: '123:kept', COMPUTER_TOKEN_1: 'one' });
    expect(env.COMPUTER_TOKEN_2).toMatch(/^[0-9a-f]{48}$/);
    expect(p.ran).not.toContain('docker compose up -d --build');
  });

  it('takes a Google client and the address Google sends the browser back to', async () => {
    const p = person([
      'sk-good',
      TOKEN,
      'not-an-id',
      '42-abc.apps.googleusercontent.com',
      'GOCSPX-secret',
      'https://capy.example.com/',
      'n',
    ]);
    await onboard(root, p.io);
    const env = parseEnv(await readFile(join(root, '.env'), 'utf8'));
    expect(env).toMatchObject({
      GOOGLE_CLIENT_ID: '42-abc.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'GOCSPX-secret',
      PUBLIC_URL: 'https://capy.example.com',
    });
    expect(p.output()).toContain('https://capy.example.com/oauth/google/callback');
    expect(p.asked.find(a => a.question.startsWith('Google client secret'))?.secret).toBe(true);
  });

  it('without Docker, still writes .env and says what to do once Docker is there', async () => {
    const p = person(['sk-good', TOKEN, ''], { docker: false });
    expect(await onboard(root, p.io)).toBe(false);
    expect(parseEnv(await readFile(join(root, '.env'), 'utf8')).DEEPSEEK_API_KEY).toBe('sk-good');
    expect(p.output()).toContain('not installed');
    expect(p.ran.some(line => line.includes('up -d'))).toBe(false);
  });

  it('waits for the link while the assistant starts, and says so when it already has its people', async () => {
    const p = person(['sk-good', TOKEN, '', ''], {
      logs: ['', 'x started {}\n', 'x telegram bot {"username":"capy_test_bot"}\n'],
    });
    expect(await onboard(root, p.io)).toBe(true);
    expect(p.ran.filter(line => line.includes('compose logs'))).toHaveLength(3);
    expect(p.output()).toContain('message @capy_test_bot');
  });
});
