/** Browser-based account authorization and paired iPhone requests share this HTTP listener (DESIGN.md §8). */
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

/** Answers a request and returns true, or returns false when it isn't its to answer. */
export type WebHandler = (req: IncomingMessage, url: URL, res: ServerResponse) => Promise<boolean>;

export interface WebOptions {
  port: number;
  handlers: WebHandler[];
  /**
   * Addresses that get no answer at all. The assistant stands on every computer's network, so without this an
   * agent's shell could knock on this door directly (DESIGN.md §6).
   */
  refuses?: (address: string) => boolean;
  log?: (line: string, detail?: unknown) => void;
}

/** Starts listening; resolves with the port in use (the one asked for, or the one picked when it was 0). */
export function startWeb(options: WebOptions, signal: AbortSignal): Promise<number> {
  const server = createServer(async (req, res) => {
    if (options.refuses?.((req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''))) return void req.socket.destroy();
    try {
      const url = new URL(req.url ?? '/', 'http://assistant');
      if (req.method === 'GET' && url.pathname === '/health') return void res.writeHead(200).end('ok');
      for (const handler of options.handlers) if (await handler(req, url, res)) return;
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
    } catch (e) {
      options.log?.('web request failed', { error: String(e) });
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  signal.addEventListener('abort', () => server.close(), { once: true });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, () => resolve((server.address() as { port: number }).port));
  });
}

/**
 * The networks the computers are on, as this process sees them: each of its own interfaces that one of the computers'
 * addresses falls in. Nothing on those networks has any business at the web door. (A computer reached through this
 * host's loopback, as in development, is not on a network of its own: loopback is never refused.)
 */
export async function networksOf(urls: string[], log?: (line: string, detail?: unknown) => void): Promise<BlockList> {
  const refused = new BlockList();
  const mine = Object.values(networkInterfaces())
    .flat()
    .filter(i => i && !i.internal && i.family === 'IPv4' && i.cidr);
  for (const url of urls) {
    const host = new URL(url).hostname;
    const address = isIPv4(host)
      ? host
      : await lookup(host, 4).then(
          a => a.address,
          () => undefined,
        );
    if (!address) {
      log?.('a computer could not be found by name; its network is not shut out of the web door', { host });
      continue;
    }
    for (const i of mine) {
      const [net, bits] = i!.cidr!.split('/');
      const subnet = new BlockList();
      subnet.addSubnet(net!, Number(bits));
      if (subnet.check(address)) refused.addSubnet(net!, Number(bits));
    }
  }
  return refused;
}
