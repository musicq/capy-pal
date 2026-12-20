import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The egress proxy as it runs in its container, here as plain processes. Nothing leaves this machine: the "internet"
 * is a small server on 127.0.0.1, which the strict proxy must refuse like any other private address, and which a
 * second proxy is told to treat as public (EGRESS_TEST_ALLOW) so the forwarding itself can be watched.
 */
type Proxy = { port: number; lines: string[]; child: ChildProcess };
let target: Server;
let targetPort: number;
let strict: Proxy;
let lenient: Proxy;

const freePort = () =>
  new Promise<number>(resolve => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function startProxy(env: Record<string, string>): Promise<Proxy> {
  const port = await freePort();
  const child = spawn('node', ['egress/proxy.mjs'], {
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines: string[] = [];
  let rest = '';
  child.stdout!.on('data', chunk => {
    const parts = (rest + String(chunk)).split('\n');
    rest = parts.pop() ?? '';
    lines.push(...parts);
  });
  const proxy = { port, lines, child };
  for (let i = 0; i < 100; i++) {
    const up = await ask(proxy, '/health').catch(() => undefined);
    if (up?.status === 200) return proxy;
    await sleep(50);
  }
  throw new Error('the proxy did not start');
}

const body = async (res: IncomingMessage) => {
  let text = '';
  for await (const chunk of res) text += chunk;
  return text;
};

/** A plain-http request the way a client sends it to a proxy: the whole URL on the request line. */
function ask(proxy: Proxy, url: string, options: { method?: string; send?: string } = {}) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: proxy.port, path: url, method: options.method ?? 'GET', agent: false },
      res => void body(res).then(text => resolve({ status: res.statusCode ?? 0, text }), reject),
    );
    req.on('error', reject);
    req.end(options.send);
  });
}

/** CONNECT: the status the proxy answers with, and the open tunnel when it said yes. */
function tunnel(proxy: Proxy, authority: string) {
  return new Promise<{ status: number; socket: Socket }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: authority, agent: false });
    req.on('connect', (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on('error', reject);
    req.end();
  });
}

const refused = async (proxy: Proxy, authority: string) => {
  const { status, socket } = await tunnel(proxy, authority);
  socket.destroy();
  return status;
};

/** the log line about this target, once the proxy has written it (it looks the client's name up first) */
async function logged(proxy: Proxy, needle: string) {
  for (let i = 0; i < 60; i++) {
    const line = proxy.lines.find(l => l.includes(needle));
    if (line) return line;
    await sleep(50);
  }
  return undefined;
}

beforeAll(async () => {
  target = createHttpServer(async (req, res) => {
    res.setHeader('x-seen-proxy-header', String(req.headers['proxy-authorization'] ?? 'none'));
    res.end(`${req.method} ${req.url} ${await body(req)}`);
  });
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
  targetPort = (target.address() as { port: number }).port;
  strict = await startProxy({ EGRESS_PORTS: `80,443,${targetPort}` });
  lenient = await startProxy({ EGRESS_PORTS: `80,443,${targetPort}`, EGRESS_TEST_ALLOW: '127.0.0.1' });
});
afterAll(() => {
  strict?.child.kill();
  lenient?.child.kill();
  target?.close();
});

describe('the egress proxy', () => {
  it('refuses this machine, however it is spelled', async () => {
    for (const host of ['127.0.0.1', '127.1', '2130706433', '0x7f.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]']) {
      expect(await refused(strict, `${host}:${targetPort}`), host).toBe(403);
    }
    const plain = await ask(strict, `http://127.0.0.1:${targetPort}/`);
    expect(plain.status).toBe(403);
    expect(plain.text).toContain('not a public address');
    expect((await ask(strict, `http://localhost:${targetPort}/`)).status).toBe(403);
  });

  it('refuses private, carrier-NAT, link-local and other non-public addresses', async () => {
    const hosts = [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '100.100.100.100',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.249.1',
      '224.0.0.1',
      '255.255.255.255',
      '[fc00::1]',
      '[fd07:b51a:cc66::1]',
      '[fe80::1]',
      '[ff02::1]',
      '[64:ff9b::7f00:1]',
      '[2002:7f00:1::1]',
      '[::]',
    ];
    for (const host of hosts) expect(await refused(strict, `${host}:443`), host).toBe(403);
    expect((await ask(strict, 'http://169.254.169.254/latest/meta-data/')).status).toBe(403);
  });

  it('refuses ports outside the list, even on an address it would allow', async () => {
    expect(await refused(lenient, '127.0.0.1:22')).toBe(403);
    expect((await ask(lenient, 'http://127.0.0.1:7410/health')).status).toBe(403);
    expect(await logged(lenient, '127.0.0.1:22 denied')).toContain('port 22 is not allowed');
  });

  it('passes a plain http request on, without the headers meant for the proxy', async () => {
    const got = await ask(lenient, `http://127.0.0.1:${targetPort}/a/b?q=secret`);
    expect(got).toEqual({ status: 200, text: 'GET /a/b?q=secret ' });
    const posted = await ask(lenient, `http://127.0.0.1:${targetPort}/in`, { method: 'POST', send: 'payload' });
    expect(posted).toEqual({ status: 200, text: 'POST /in payload' });

    const seen = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: lenient.port,
          path: `http://127.0.0.1:${targetPort}/`,
          headers: { 'proxy-authorization': 'Basic abc' },
          agent: false,
        },
        res => {
          res.resume();
          resolve(String(res.headers['x-seen-proxy-header']));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(seen).toBe('none');
  });

  it('opens a tunnel that carries bytes both ways', async () => {
    const { status, socket } = await tunnel(lenient, `127.0.0.1:${targetPort}`);
    expect(status).toBe(200);
    socket.write(`GET /through HTTP/1.1\r\nhost: target\r\nconnection: close\r\n\r\n`);
    let text = '';
    for await (const chunk of socket) text += chunk;
    expect(text).toContain('200 OK');
    expect(text).toContain('GET /through');
  });

  it('writes one line per connection: who, where, the verdict, and never the path or query', async () => {
    await ask(lenient, `http://127.0.0.1:${targetPort}/private/path?token=hunter2`);
    const allowed = await logged(lenient, `GET 127.0.0.1:${targetPort} allowed`);
    expect(allowed).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z \S+ GET 127\.0\.0\.1:\d+ allowed 127\.0\.0\.1$/);
    await ask(strict, `http://127.0.0.1:${targetPort}/private/path?token=hunter2`);
    expect(await logged(strict, `GET 127.0.0.1:${targetPort} denied`)).toContain('127.0.0.1 is not a public address');
    expect(await refused(strict, `localhost:${targetPort}`)).toBe(403);
    expect(await logged(strict, `CONNECT localhost:${targetPort} denied`)).toBeTruthy();
    for (const line of [...strict.lines, ...lenient.lines]) expect(line).not.toMatch(/hunter2|private\/path/);
  });

  it('answers a request it cannot serve and survives bytes that are not http', async () => {
    expect((await ask(strict, '/not-a-proxy-request')).status).toBe(400);
    expect((await ask(strict, 'ftp://example.com/')).status).toBe(400);
    expect(await refused(strict, 'no-port-here')).toBe(400);
    // a name that does not resolve: refused, not hung (.invalid never resolves)
    expect(await refused(strict, 'nothing.invalid:443')).toBe(403);
    // something that connects and talks nonsense, and something that connects and leaves mid-request
    await new Promise<void>(resolve => {
      const s = connect(strict.port, '127.0.0.1', () => s.end('\x00\x01 this is not http\r\n\r\n'));
      s.on('error', () => {});
      s.on('close', () => resolve());
      s.resume();
    });
    await new Promise<void>(resolve => {
      const s = connect(strict.port, '127.0.0.1', () => {
        s.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\n');
        s.destroy();
        resolve();
      });
    });
    await sleep(100);
    expect(strict.child.exitCode).toBeNull();
    expect((await ask(strict, '/health')).status).toBe(200);
  });

  it('reports a public-looking target that does not answer as a gateway error, not a hang', async () => {
    const closed = await freePort();
    const open = await startProxy({ EGRESS_PORTS: String(closed), EGRESS_TEST_ALLOW: '127.0.0.1' });
    try {
      expect(await refused(open, `127.0.0.1:${closed}`)).toBe(502);
      expect((await ask(open, `http://127.0.0.1:${closed}/`)).status).toBe(502);
      expect(await logged(open, `127.0.0.1:${closed} failed`)).toContain('ECONNREFUSED');
    } finally {
      open.child.kill();
    }
  });
});
