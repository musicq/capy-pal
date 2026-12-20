import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clipMiddle, shellTool } from '../src/agent/builtin/shell.ts';
import type { ToolContext } from '../src/agent/tools.ts';
import { createComputer, type Computer } from '../src/computer.ts';

const TOKEN = 'test-token-0123456789abcdef';
let runner: ChildProcess;
let home: string;
let url: string;
let computer: Computer;

const freePort = () =>
  new Promise<number>(resolve => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** The runner as it runs in the container, here as a plain process with a scratch folder for a home. */
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'capy-computer-'));
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  runner = spawn('node', ['computer/runner.mjs'], {
    env: { ...process.env, PORT: String(port), COMPUTER_TOKEN: TOKEN, COMPUTER_HOME: home, BEAT_MS: '50' },
    stdio: 'ignore',
  });
  computer = createComputer({ url, token: TOKEN });
  for (let i = 0; i < 100 && (await computer.health()); i++) await new Promise(r => setTimeout(r, 50));
});
afterAll(async () => {
  runner.kill();
  await rm(home, { recursive: true, force: true });
});

const ctx: ToolContext = { userId: 'u', turnId: 't', key: 't:1:0', background: false, now: new Date() };

describe('the computer', () => {
  it('runs a command in its home and returns what it printed and how it ended', async () => {
    expect(await computer.exec('echo out; echo err >&2; pwd')).toMatchObject({
      exitCode: 0,
      timedOut: false,
      truncated: false,
    });
    const r = await computer.exec('echo hello > note.txt && cat note.txt && exit 3');
    expect(r).toMatchObject({ exitCode: 3, output: 'hello\n' });
    // files stay; the working directory and variables of one command don't reach the next
    expect((await computer.exec('cd /tmp; X=1; cat ~/note.txt')).output).toBe('hello\n');
    expect((await computer.exec('echo "${X:-unset}"; pwd')).output).toContain('unset');
  });

  it('stops a command that runs too long, with everything it started', async () => {
    const started = Date.now();
    const r = await computer.exec('sleep 30 | sleep 30', { timeoutMs: 400 });
    expect(r).toMatchObject({ timedOut: true, exitCode: 124 });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('keeps answering while a long command runs, and the answer still reads', async () => {
    const res = await fetch(`${url}/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ command: 'sleep 0.4; echo done' }),
    });
    const raw = await res.text();
    // the spaces that went out while it ran
    expect(raw.length - raw.trimStart().length).toBeGreaterThan(2);
    expect(JSON.parse(raw)).toMatchObject({ exitCode: 0, output: 'done\n' });
  });

  it('keeps only so much output', async () => {
    const r = await computer.exec('head -c 300000 /dev/zero | tr "\\0" x');
    expect(r.truncated).toBe(true);
    expect(r.output.length).toBe(200_000);
  });

  it('answers nobody without the token, and does not show it to the commands it runs', async () => {
    const stranger = createComputer({ url, token: 'wrong-token-0123456789' });
    await expect(stranger.exec('echo hi')).rejects.toThrow('401');
    expect((await computer.exec('echo "[$COMPUTER_TOKEN]"')).output).toBe('[]\n');
  });
});

describe('the shell tool', () => {
  it('hands the output to the model as outside content, and a failure as a failure', async () => {
    const shell = shellTool(computer);
    expect(shell.spec).toMatchObject({ risk: 'reversible_write', external: true });
    expect(await shell.run(ctx, { command: 'echo 42' })).toEqual({ content: '42', isError: false, external: true });
    const failed = await shell.run(ctx, { command: 'ls /no/such/place' });
    expect(failed).toMatchObject({ isError: true, external: true });
    expect(failed.content).toContain('exit code');
    expect((await shell.run(ctx, { command: 'true' })).content).toBe('(no output)');
    expect((await shell.run(ctx, { command: 'sleep 5', timeout_s: 0.3 })).content).toContain('stopped after');
  });

  it('says so when the computer cannot be reached', async () => {
    const gone = shellTool(createComputer({ url: 'http://127.0.0.1:9', token: TOKEN }));
    const r = await gone.run(ctx, { command: 'echo hi' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Can't reach the computer");
  });

  it('shows the start and the end of a long output', () => {
    const clipped = clipMiddle(`${'a'.repeat(100)}${'b'.repeat(100)}`, 40);
    expect(clipped.startsWith('a'.repeat(20))).toBe(true);
    expect(clipped.endsWith('b'.repeat(20))).toBe(true);
    expect(clipped).toContain('160 characters left out in the middle');
  });
});
