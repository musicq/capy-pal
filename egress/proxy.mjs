/**
 * The computers' only way out (DESIGN.md §6): a forward proxy that reaches the public internet and nothing else.
 * Plain Node, no dependencies.
 *
 * The computers sit on networks with no route out; this proxy is on each of them and on a network that has one. A
 * computer may ask for
 *
 *   CONNECT host:port           a tunnel, which is how https goes
 *   GET http://host[:port]/…    plain http, in the absolute form a proxy is asked in
 *
 * and gets it only when the port is allowed (80 and 443; EGRESS_PORTS widens the list) and every address the name
 * resolves to is a public one. The proxy does the resolving and then connects to the address it checked, never to the
 * name again, so a name that points at this host, the LAN, another computer or 169.254.169.254 is refused, whether it
 * is spelled as an address, hidden behind DNS (127.0.0.1.nip.io) or switched between two lookups.
 *
 * One line per connection goes to stdout: time, who asked, method, host:port, allowed/denied/failed and why. Never a
 * path, a query string or a body. It holds no secrets and checks no passwords: whoever can reach it gets the same
 * public internet.
 */
import { lookup, Resolver } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { BlockList, connect, isIP } from 'node:net';

const PORT = Number(process.env.PORT ?? 3128);
const PORTS = new Set(
  (process.env.EGRESS_PORTS ?? '80,443')
    .split(',')
    .map(Number)
    .filter(n => Number.isInteger(n) && n > 0 && n < 65536),
);
/** Tests only: addresses to treat as public, so a test can stand up a target on 127.0.0.1. Never set in compose. */
const TEST_ALLOW = new Set((process.env.EGRESS_TEST_ALLOW ?? '').split(',').filter(Boolean));
const LOOKUP_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** a tunnel or a response that has carried nothing for this long is dropped */
const IDLE_TIMEOUT_MS = 600_000;
/** how many of a name's addresses are tried before giving up */
const MAX_TRIES = 4;

/** Everything that is not the public internet: this host, private networks, link-local, carrier NAT, test ranges. */
const SPECIAL = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"; OrbStack keeps the host's services here
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier NAT, Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking; OrbStack's own machines live here
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])
  SPECIAL.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['2001::', 23], // Teredo and other protocol assignments
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4: an IPv4 address in disguise
  ['3fff::', 20],
])
  SPECIAL.addSubnet(net, bits, 'ipv6');
/**
 * For IPv6 the rule is the other way round: only global unicast counts. That leaves out ::1, fc00::/7, fe80::/10,
 * multicast, and every way of wrapping an IPv4 address (::ffff:0:0/96, 64:ff9b::/96) in one go.
 */
const GLOBAL6 = new BlockList();
GLOBAL6.addSubnet('2000::', 3, 'ipv6');

function isPublic({ address, family }) {
  if (TEST_ALLOW.has(address)) return true;
  try {
    if (family === 4) return !SPECIAL.check(address, 'ipv4');
    return GLOBAL6.check(address, 'ipv6') && !SPECIAL.check(address, 'ipv6');
  } catch {
    // not an address BlockList understands (a zone id, say)
    return false;
  }
}

const within = (promise, ms, what) =>
  Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error(what)), ms).unref())]);

/** `host:port` or `[v6]:port` → { host, port }, or undefined. The port must be spelled out. */
function parseAuthority(authority) {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]/@\s]+):(\d{1,5})$/i.exec(String(authority ?? ''));
  return m ? { host: m[1], port: Number(m[2]) } : undefined;
}

const bare = host =>
  host
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();

/**
 * May this computer go there? Resolves the name once and answers with the addresses to connect to, or with why not.
 * One private address among several public ones is enough to refuse: which one gets used is not the asker's to steer.
 */
async function vet(host, port) {
  if (!PORTS.has(port)) return { why: `port ${port} is not allowed` };
  const name = bare(host);
  const literal = isIP(name);
  let found;
  try {
    // getaddrinfo also reads the odd spellings (127.1, 2130706433, 0x7f.0.0.1); whatever it makes of them is checked
    found = literal
      ? [{ address: name, family: literal }]
      : await within(lookup(name, { all: true }), LOOKUP_TIMEOUT_MS, 'lookup timed out');
  } catch (e) {
    return { why: `cannot resolve (${e.code ?? e.message})` };
  }
  if (!found.length) return { why: 'cannot resolve (no addresses)' };
  const bad = found.find(a => !isPublic(a));
  if (bad) return { why: `${bad.address} is not a public address` };
  // IPv4 first: this container usually has no IPv6 route
  return { addresses: found.toSorted((a, b) => a.family - b.family).slice(0, MAX_TRIES) };
}

function dial({ address, family }, port) {
  return new Promise((yes, no) => {
    const socket = connect({ host: address, port, family });
    const timer = setTimeout(() => socket.destroy(new Error('connect timed out')), CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      yes(socket);
    });
    socket.once('error', e => {
      clearTimeout(timer);
      no(e);
    });
  });
}

/** A connection to the first of the checked addresses that answers. */
async function open(addresses, port) {
  let last;
  for (const address of addresses) {
    try {
      return await dial(address, port);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** Docker's DNS knows its containers by address; a name reads better in the log than 192.168.97.3. */
const resolver = new Resolver({ timeout: 500, tries: 1 });
const names = new Map();
async function whoIs(socket) {
  const ip = String(socket.remoteAddress ?? '?').replace(/^::ffff:/, '');
  const known = names.get(ip);
  if (known && Date.now() - known.at < 60_000) return known.name;
  // e.g. capy-pal-computer-2-1.capy-pal_seat-2
  const name = await resolver.reverse(ip).then(
    found => found[0]?.split('.')[0] || ip,
    () => ip,
  );
  if (names.size > 1000) names.clear();
  names.set(ip, { name, at: Date.now() });
  return name;
}

/** what a client sent, made safe to print on one line */
const printable = text =>
  String(text)
    .replace(/[^\x21-\x7e]/g, '?')
    .slice(0, 300);

function log(socket, method, target, verdict, why) {
  const at = new Date().toISOString();
  whoIs(socket).then(who => console.log([at, who, printable(method), printable(target), verdict, why].join(' ')));
}

/** Headers that belong to one hop and are not passed on, plus whatever `Connection` names. */
const HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
];
function forwardable(rawHeaders, connection) {
  const drop = new Set([
    ...HOP,
    ...String(connection ?? '')
      .toLowerCase()
      .split(/[\s,]+/),
  ]);
  const kept = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2)
    if (!drop.has(rawHeaders[i].toLowerCase())) kept.push(rawHeaders[i], rawHeaders[i + 1]);
  return kept;
}

/** Two sockets joined until either ends, fails or goes quiet. */
function join(a, b) {
  const shut = () => {
    a.destroy();
    b.destroy();
  };
  for (const s of [a, b]) {
    s.setTimeout(IDLE_TIMEOUT_MS, shut);
    s.on('error', shut);
    s.on('close', shut);
  }
  a.pipe(b);
  b.pipe(a);
}

const refuse = (socket, status, text) =>
  socket.end(
    `HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text) + 1}\r\nconnection: close\r\n\r\n${text}\n`,
  );

async function tunnel(req, client, head) {
  client.on('error', () => {});
  const target = parseAuthority(req.url);
  if (!target) {
    log(client, 'CONNECT', req.url, 'denied', 'not host:port');
    return refuse(client, '400 Bad Request', 'egress: CONNECT wants host:port');
  }
  const label = `${bare(target.host)}:${target.port}`;
  const { addresses, why } = await vet(target.host, target.port);
  if (!addresses) {
    log(client, 'CONNECT', label, 'denied', why);
    return refuse(client, '403 Forbidden', `egress: ${label} refused: ${why}`);
  }
  let upstream;
  try {
    upstream = await open(addresses, target.port);
  } catch (e) {
    log(client, 'CONNECT', label, 'failed', e.code ?? e.message);
    return refuse(client, '502 Bad Gateway', `egress: could not connect to ${label}: ${e.code ?? e.message}`);
  }
  log(client, 'CONNECT', label, 'allowed', upstream.remoteAddress);
  if (client.destroyed) return upstream.destroy();
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head.length) upstream.write(head);
  join(client, upstream);
}

async function forward(req, res) {
  const say = (status, text) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' }).end(`${text}\n`);
  };
  if (req.url === '/health' && req.method === 'GET') return say(200, 'ok');
  const url = URL.canParse(req.url) ? new URL(req.url) : undefined;
  if (url?.protocol !== 'http:' || !url.hostname) {
    log(req.socket, req.method, '-', 'denied', 'not an absolute http:// URL');
    return say(400, 'egress: this is a forward proxy; ask for http://host/… or CONNECT host:port');
  }
  const port = Number(url.port || 80);
  const label = `${bare(url.hostname)}:${port}`;
  const { addresses, why } = await vet(url.hostname, port);
  if (!addresses) {
    log(req.socket, req.method, label, 'denied', why);
    return say(403, `egress: ${label} refused: ${why}`);
  }
  let socket;
  try {
    socket = await open(addresses, port);
  } catch (e) {
    log(req.socket, req.method, label, 'failed', e.code ?? e.message);
    return say(502, `egress: could not connect to ${label}: ${e.code ?? e.message}`);
  }
  log(req.socket, req.method, label, 'allowed', socket.remoteAddress);
  // one request per upstream connection, on the socket to the address that was checked
  const upstream = request({
    createConnection: () => socket,
    method: req.method,
    path: url.pathname + url.search,
    headers: [...forwardable(req.rawHeaders, req.headers.connection), 'Connection', 'close'],
    setHost: false,
  });
  upstream.setTimeout(IDLE_TIMEOUT_MS, () => upstream.destroy(new Error('upstream went quiet')));
  upstream.on('response', answer => {
    res.writeHead(
      answer.statusCode ?? 502,
      answer.statusMessage,
      forwardable(answer.rawHeaders, answer.headers.connection).filter(
        // the body is re-framed on the way back, so the upstream's framing header would lie
        (_, i, all) => all[i - (i % 2)].toLowerCase() !== 'transfer-encoding',
      ),
    );
    answer.pipe(res);
    answer.on('error', () => res.destroy());
  });
  upstream.on('error', e => say(502, `egress: ${label}: ${e.code ?? e.message}`));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

const server = createServer((req, res) => {
  forward(req, res).catch(e => {
    console.error(`${new Date().toISOString()} request failed: ${e?.stack ?? e}`);
    res.destroy();
  });
});
server.on('connect', (req, client, head) => {
  tunnel(req, client, head).catch(e => {
    console.error(`${new Date().toISOString()} tunnel failed: ${e?.stack ?? e}`);
    client.destroy();
  });
});
// bytes that are not HTTP: answer once if the socket still listens, then let go
server.on('clientError', (_, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
  else socket.destroy();
});
// One computer's broken connection must not cut everyone else's tunnels: say what happened and carry on.
process.on('uncaughtException', e => console.error(`${new Date().toISOString()} uncaught: ${e?.stack ?? e}`));
process.on('unhandledRejection', e => console.error(`${new Date().toISOString()} unhandled: ${e?.stack ?? e}`));

server.listen(PORT, () => console.log(`egress listening on ${PORT}, ports ${[...PORTS].join(',')}`));
