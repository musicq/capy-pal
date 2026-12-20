/**
 * The agent's computer, from the inside: a small HTTP service that runs shell commands for the assistant
 * (DESIGN.md §6). It is the only thing listening in the container. Plain Node, no dependencies.
 *
 *   POST /exec          { command, timeoutMs? }  →  { exitCode, output, timedOut, truncated }
 *   PUT  /files?path=…  the file's bytes         →  { path, size }     (what the user sent, put where the agent finds it)
 *   GET  /files?path=…                           →  the file's bytes   (what the agent sends back)
 *   GET  /health                                 →  { ok: true }
 *
 * File paths are inside the home directory: relative ones start there, and `~/` means the same.
 *
 * Every request carries `Authorization: Bearer <COMPUTER_TOKEN>`. Each command is a fresh `bash -lc` in the home
 * directory: nothing but files carries over from one to the next.
 */
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';

const PORT = Number(process.env.PORT ?? 7410);
const TOKEN = process.env.COMPUTER_TOKEN ?? '';
const HOME = process.env.COMPUTER_HOME ?? homedir();
const DEFAULT_TIMEOUT_MS = 30_000;
/** the longest anything runs: a long recording turned into words (the agent's own commands are held to less) */
const MAX_TIMEOUT_MS = 900_000;
const BEAT_MS = Number(process.env.BEAT_MS ?? 20_000);
/** what one command may print before the rest is dropped */
const MAX_OUTPUT = 200_000;
const MAX_BODY = 1_000_000;
/** the largest file taken in or handed out: a little over what a chat app carries */
const MAX_FILE = 64 * 1024 * 1024;

if (TOKEN.length < 16) {
  console.error('COMPUTER_TOKEN is missing or shorter than 16 characters; refusing to start');
  process.exit(1);
}

function authorized(req) {
  const given = Buffer.from(String(req.headers.authorization ?? ''));
  const wanted = Buffer.from(`Bearer ${TOKEN}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function run(command, timeoutMs) {
  return new Promise(done => {
    // its own process group, so a timeout takes the whole pipeline down and not just the shell
    const child = spawn('bash', ['-lc', command], {
      cwd: HOME,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, COMPUTER_TOKEN: '', HOME, TERM: 'dumb' },
    });
    let output = '';
    let truncated = false;
    let timedOut = false;
    const take = chunk => {
      if (output.length >= MAX_OUTPUT) return void (truncated = true);
      output += chunk.toString('utf8');
      if (output.length > MAX_OUTPUT) {
        output = output.slice(0, MAX_OUTPUT);
        truncated = true;
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.on('error', e => {
      clearTimeout(timer);
      done({ exitCode: 127, output: String(e.message), timedOut: false, truncated: false });
    });
    child.on('close', code => {
      clearTimeout(timer);
      // whatever it left running in the background goes with it
      kill();
      done({ exitCode: timedOut ? 124 : (code ?? 1), output, timedOut, truncated });
    });
  });
}

/** A path inside the home directory, or undefined when it points outside. */
function inHome(path) {
  if (typeof path !== 'string' || !path) return undefined;
  const full = resolve(HOME, path.replace(/^~\//, ''));
  return full === HOME || full.startsWith(HOME + sep) ? full : undefined;
}

async function putFile(req, res, path) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FILE) return send(res, 413, { error: 'file too large' });
    chunks.push(chunk);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.concat(chunks));
  send(res, 200, { path, size });
}

async function getFile(res, path) {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return send(res, 404, { error: 'no such file' });
  if (info.size > MAX_FILE) return send(res, 413, { error: 'file too large' });
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': info.size });
  createReadStream(path).pipe(res);
}

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
  if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
  const url = new URL(req.url ?? '/', 'http://computer');
  if (url.pathname === '/files') {
    const path = inHome(url.searchParams.get('path'));
    if (!path) return send(res, 400, { error: 'path must be inside the home directory' });
    if (req.method === 'PUT') return putFile(req, res, path).catch(e => send(res, 500, { error: String(e.message) }));
    if (req.method === 'GET') return getFile(res, path).catch(e => send(res, 500, { error: String(e.message) }));
  }
  if (req.method !== 'POST' || url.pathname !== '/exec') return send(res, 404, { error: 'not found' });
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return send(res, 413, { error: 'command too long' });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, { error: 'body must be JSON' });
  }
  if (typeof body?.command !== 'string' || !body.command.trim()) return send(res, 400, { error: 'no command' });
  const asked = Number(body.timeoutMs);
  const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  // A long command would otherwise answer nothing for minutes, and an HTTP client gives up on a silent server (Node's
  // fetch after five). So the answer starts at once and a space goes out now and then: JSON may begin with spaces.
  res.writeHead(200, { 'content-type': 'application/json' });
  res.flushHeaders();
  const beat = setInterval(() => res.write(' '), BEAT_MS);
  try {
    res.end(JSON.stringify(await run(body.command, timeoutMs)));
  } finally {
    clearInterval(beat);
  }
}).listen(PORT, () => console.log(`computer listening on ${PORT}, home ${HOME}`));
