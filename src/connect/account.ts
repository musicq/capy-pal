import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, ok, type Tool } from '../agent/tools.ts';
import type { Computer } from '../computer.ts';
import { calendarTools, calendarNotices } from './calendar.ts';
import { driveTools } from './drive.ts';
import { contactTools, taskTools } from './organizer.ts';
import type { Connection, Store, User } from '../store/index.ts';
import {
  EMAIL_SCOPE,
  GMAIL_SCOPE,
  grantedServices,
  pkce,
  Revoked,
  serviceNames,
  SERVICES,
  type Service,
  type Google,
} from './google.ts';
import { createMail } from './gmail.ts';

export const GOOGLE = 'google';
export const CONNECT_TOOL = 'connect';
const LINK_TTL_MS = 30 * 60_000;
export interface GoogleConnectorOptions {
  store: Store;
  google: Google;
  /** how the user's browser reaches this assistant: the links handed out start with it */
  publicUrl: string;
  /** the user's own computer, where their mail is put; undefined when they have none */
  computerOf(userId: string): Promise<Computer | undefined>;
  /** has the agent take a turn on something that happened; `tainted` when the text holds words from a mail */
  wake(userId: string, text: string, options?: { tainted?: boolean; dedupe?: string }): Promise<void>;
  /** the pause between two mails fetched; tests don't wait */
  fetchEveryMs?: number;
  now?: () => Date;
  log?: (line: string, detail?: unknown) => void;
}

export type GoogleConnector = ReturnType<typeof createGoogleConnector>;

const guideStyle = readFileSync(new URL('./guide.css', import.meta.url), 'utf8');
const page = (title: string, words: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>${title} · Capy</title><style>${guideStyle}</style></head><body><main><header><span class="brand" aria-hidden="true">c</span> Capy <small>Google account</small></header>` +
  `<article><h1>${title}</h1>${words}</article></main></body></html>`;
const examples: Record<Service, string> = {
  gmail: 'Any important emails lately?',
  calendar: 'What’s on my calendar tomorrow?',
  drive: 'Find my most recent files',
  contacts: 'Find a contact’s email address',
  tasks: 'What to-dos haven’t I finished?',
};
const escape = (s: string) =>
  s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const labels = (services: Service[]) => services.map(s => SERVICES[s].label).join(', ');

export function createGoogleConnector(options: GoogleConnectorOptions) {
  const { store, google } = options;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const base = options.publicUrl.replace(/\/+$/, '');
  // Re-read the connection by generation even for a cached token: a tool from an earlier
  // step may run after a disconnect or account change in the same turn.
  const refreshing = new Map<string, Promise<string>>();
  const tokenOf =
    (conn: Connection) =>
    async (fresh = false): Promise<string> => {
      const current = await store.connectionById(conn.id);
      if (current?.status !== 'active')
        throw new Error('The Google connection has changed. Check which tools you have now.');
      if (
        !fresh &&
        current.accessToken &&
        current.accessExpiresAt &&
        current.accessExpiresAt.getTime() - now().getTime() > 60_000
      )
        return current.accessToken;
      const pending = refreshing.get(conn.id);
      if (pending) return pending;
      const refresh = google
        .refresh(current.refreshToken)
        .then(async renewed => {
          const expires = now().getTime() + renewed.expiresAt.getTime() - Date.now();
          await store.updateConnection(conn.id, {
            accessToken: renewed.accessToken,
            accessExpiresAt: new Date(expires),
          });
          return renewed.accessToken;
        })
        .finally(() => refreshing.delete(conn.id));
      refreshing.set(conn.id, refresh);
      return refresh;
    };
  async function broke(conn: Connection, why: string) {
    if (!(await store.breakConnection(conn.id, why))) return;
    await options.wake(
      conn.userId,
      `The authorization for ${labels(grantedServices(conn.scopes))} (${conn.account}) has stopped working. Tell the user they need to connect again to keep using it (use connect to give them a link).`,
    );
  }
  const mail = createMail(options, conn => google.gmail(tokenOf(conn)), broke);
  const calendarRuns = new Map<string, Promise<void>>();
  const checkedAt = new Map<string, number>();
  function pollCalendar(conn: Connection) {
    const at = now();
    if (calendarRuns.has(conn.id) || at.getTime() - (checkedAt.get(conn.id) ?? -Infinity) < 120_000) return;
    checkedAt.set(conn.id, at.getTime());
    const run = (async () => {
      const notices = await calendarNotices(google.api('calendar', tokenOf(conn)), at);
      if (!notices.length || (await store.connectionById(conn.id))?.status !== 'active') return;
      for (const notice of notices)
        await options.wake(conn.userId, notice.text, {
          tainted: true,
          dedupe: JSON.stringify(['calendar', conn.account, ...notice.key]),
        });
    })()
      .catch(async e => {
        if (e instanceof Revoked) await broke(conn, e.message);
        else log('calendar poll failed', { userId: conn.userId, error: String(e) });
      })
      .finally(() => calendarRuns.delete(conn.id));
    calendarRuns.set(conn.id, run);
  }

  /** The way in. Always there: with a connection it is how the user connects again or changes account. */
  const connectTool = (connected?: Connection): Tool => ({
    spec: {
      name: CONNECT_TOOL,
      description: `Google services that can be connected: ${labels(serviceNames)}. When the user asks what Google can connect, tell them these options. Authorized now: ${connected ? labels(grantedServices(connected.scopes)) + ' (' + connected.account + ')' : 'none'}. When the user wants to turn on services, put the ones they chose in services; several at once is fine, and the existing permissions are renewed along with them. Also use it to switch accounts. Send the one-time authorization link to the user exactly as given; it must be opened within 30 minutes.`,
      inputSchema: {
        type: 'object',
        properties: {
          services: {
            type: 'array',
            items: { type: 'string', enum: serviceNames },
            description: 'gmail, calendar, drive, contacts or tasks.',
          },
        },
      },
      risk: 'reversible_write',
    },
    async run(ctx, args) {
      const current = await store.connection(ctx.userId, GOOGLE);
      const previous = grantedServices(current?.scopes ?? '');
      const asked = args.services ?? (previous.length ? previous : ['gmail']);
      if (!Array.isArray(asked) || !asked.length || !asked.every(s => serviceNames.includes(s)))
        return fail('Choose which Google services to connect.');
      const services = [...new Set<Service>([...previous, ...asked])];
      const scopes = services.map(s => String(SERVICES[s].scope));
      if (services.some(s => s !== 'gmail')) scopes.push(EMAIL_SCOPE);
      const code = await store.addLink({
        userId: ctx.userId,
        provider: GOOGLE,
        verifier: pkce().verifier,
        scopes: scopes.join(' '),
        expiresAt: new Date(ctx.now.getTime() + LINK_TTL_MS),
      });
      const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base);
      return ok(
        `Authorization link: ${base}/connect/${code}\nSend this link to the user exactly as it is.` +
          (local ? ' It only opens in a browser on the machine this assistant runs on; tell them that too.' : ''),
      );
    },
  });

  const html = (res: ServerResponse, status: number, title: string, words: string) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(page(title, words));
  };

  return {
    /** What this user's agent has for mail: the way in when nothing is connected, the mail tools when it is. */
    async tools(user: User): Promise<Tool[]> {
      const conn = await store.connection(user.id, GOOGLE);
      if (!conn || conn.status !== 'active') return [connectTool()];
      const services = grantedServices(conn.scopes);
      const token = tokenOf(conn);
      const onComputer = !!(await options.computerOf(user.id));
      const tools: Tool[] = [];
      if (services.includes('gmail')) tools.push(...mail.tools(conn, user, onComputer));
      if (services.includes('calendar')) tools.push(...calendarTools(google.api('calendar', token)));
      if (services.includes('drive'))
        tools.push(
          ...driveTools(google.api('drive', token), google.api('sheets', token), () => options.computerOf(user.id)),
        );
      if (services.includes('contacts')) tools.push(...contactTools(google.api('contacts', token)));
      if (services.includes('tasks')) tools.push(...taskTools(google.api('tasks', token)));
      tools.push({
        spec: {
          name: services.join() === 'gmail' ? 'gmail_disconnect' : 'google_disconnect',
          description: `Disconnect this Google account, revoking the authorization for ${labels(services)} together. Use it when the user asks to disconnect the whole connection.`,
          inputSchema: { type: 'object', properties: {} },
          risk: 'reversible_write',
        },
        async run() {
          if (!(await store.connectionById(conn.id))) return fail('The connection has changed.');
          await google.revoke(conn.refreshToken);
          await store.removeConnection(conn.id);
          mail.forget(conn.id);
          checkedAt.delete(conn.id);
          return ok(
            (onComputer && services.includes('gmail')
              ? 'Disconnected. The mail files synced earlier are still in ~/mail on your own computer (not on the user’s device).'
              : 'The Google connection is disconnected.') + ' To connect again, use connect.',
          );
        },
      });
      return [
        connectTool(conn),
        ...tools.map((tool): Tool => ({
          spec: { ...tool.spec, account: conn.account },
          async run(ctx, args) {
            try {
              return await tool.run(ctx, args);
            } catch (e) {
              if (e instanceof Revoked) {
                await broke(conn, e.message);
                return fail('The Google authorization has stopped working. Use connect to connect again.');
              }
              return {
                ...fail(`Google couldn’t do it: ${e instanceof Error ? e.message : String(e)}`),
                external: true,
              };
            }
          },
        })),
      ];
    },

    /** The two pages of the sign-in. False when the request isn't for here. */
    async http(req: IncomingMessage, url: URL, res: ServerResponse): Promise<boolean> {
      if (req.method !== 'GET') return false;
      const opened = /^\/connect\/([0-9a-f]{32})$/.exec(url.pathname);
      if (opened) {
        const link = await store.link(opened[1]!, now());
        if (!link) {
          html(
            res,
            410,
            'This link no longer works',
            '<p>This authorization link has been used or has expired. Go back to your own chat, send “Reconnect Google”, and open the newest link.</p>',
          );
          return true;
        }
        if (url.searchParams.get('continue') !== '1') {
          const selected = labels(grantedServices(link.scopes ?? GMAIL_SCOPE));
          html(
            res,
            200,
            'Connect your Google account',
            `<p class="lead">This will connect ${selected}. Make sure this is a connection you asked for in your own chat.</p>
            <ol class="guide"><li><b>Choose an account at Google</b><p>Pick the email account you want Capy to use.</p></li>
            <li><b>Check what is shared</b><p>Review and accept the permissions for the chosen services on Google’s permission page.</p></li>
            <li><b>Back to Capy</b><p>After you authorize, you come back here and see what is actually connected.</p></li></ol>
            <a class="button" href="?continue=1">Choose an account at Google</a>`,
          );
          return true;
        }
        const challenge = createHash('sha256').update(link.verifier).digest('base64url');
        res.writeHead(302, {
          location: google.consentUrl(link.code, challenge, link.scopes ?? GMAIL_SCOPE),
          'cache-control': 'no-store',
        });
        res.end();
        return true;
      }
      if (url.pathname !== '/oauth/google/callback') return false;

      const state = url.searchParams.get('state') ?? '';
      const code = url.searchParams.get('code');
      if (!code) {
        html(
          res,
          400,
          'Not connected',
          '<p>Google did not complete this authorization. To continue, go back to your own chat, send “Connect Google”, then choose an account and accept the permissions.</p>',
        );
        return true;
      }
      const link = /^[0-9a-f]{32}$/.test(state) ? await store.useLink(state, now()) : undefined;
      if (!link) {
        html(
          res,
          410,
          'This link no longer works',
          '<p>This authorization link has been used or has expired. Go back to your own chat, send “Reconnect Google”, and open the newest link.</p>',
        );
        return true;
      }
      try {
        const tokens = await google.exchange(code, link.verifier);
        if (!tokens.refreshToken) throw new Error('Google did not grant long-term access');
        const requested = grantedServices(link.scopes ?? GMAIL_SCOPE);
        const enabled = grantedServices(tokens.scopes).filter(s => requested.includes(s));
        if (!enabled.length) throw new Error('The permissions for the chosen services were not accepted');
        const token = async () => tokens.accessToken;
        const emailAddress = enabled.includes('gmail')
          ? (await google.gmail(token).profile()).emailAddress
          : (await google.api('account', token).json<{ email?: string }>('/userinfo')).email;
        if (!emailAddress) throw new Error('Access to the Google account’s email address is required');
        const before = await store.connection(link.userId, GOOGLE);
        if (before?.status === 'active' && grantedServices(before.scopes).some(s => !enabled.includes(s)))
          throw new Error(
            'This authorization is missing services the existing connection uses. The existing connection was kept; get a new link and tick the original permissions again',
          );
        const keepSync =
          enabled.includes('gmail') &&
          before?.account === emailAddress &&
          grantedServices(before.scopes).includes('gmail');
        const conn = await store.saveConnection(
          {
            userId: link.userId,
            provider: GOOGLE,
            account: emailAddress,
            scopes: enabled.map(s => SERVICES[s].scope).join(' '),
            refreshToken: tokens.refreshToken,
            accessToken: tokens.accessToken,
            accessExpiresAt: tokens.expiresAt,
          },
          { previousId: before?.id ?? null, keepSync },
        );
        if (before) {
          mail.forget(before.id);
          checkedAt.delete(before.id);
        }
        log('google connected', { userId: link.userId });
        if (enabled.includes('gmail') && !conn.cursor) {
          void mail.sync(conn);
        } else {
          await options
            .wake(
              conn.userId,
              `The user has authorized ${labels(enabled)} (${emailAddress}). Tell them which services they can use now.`,
            )
            .catch(e => log('google connection notice failed', { userId: conn.userId, error: String(e) }));
        }
        html(
          res,
          200,
          'Google account connected',
          `<p class="done">${escape(emailAddress)} is connected: ${labels(enabled)}.</p>
          <h2>Try it in the chat</h2><ul>${enabled.map(s => '<li>“' + examples[s] + '”</li>').join('')}</ul>
          <p class="hint">You can close this page. To add services or disconnect the account later, just tell Capy.</p>`,
        );
      } catch (e) {
        log('google connect failed', { userId: link.userId, error: String(e) });
        html(
          res,
          502,
          'Not connected',
          `<p class="notice">${escape(e instanceof Error ? e.message : String(e))}</p><h2>Connect again</h2><p>Go back to the chat, tell Capy which Google services you want to connect, then use the new link to choose an account and accept the permissions it needs.</p>`,
        );
      }
      return true;
    },

    /** Syncs every connection that is due. */
    async tick(): Promise<void> {
      for (const conn of await store.activeConnections(GOOGLE)) {
        const enabled = grantedServices(conn.scopes);
        if (enabled.includes('gmail')) mail.tick(conn);
        if (enabled.includes('calendar')) pollCalendar(conn);
      }
    },

    /** Resolves when no sync is running. For tests and a clean shutdown. */
    async idle(): Promise<void> {
      await mail.idle();
      while (calendarRuns.size) await Promise.all(calendarRuns.values());
    },

    start(signal: AbortSignal): void {
      const run = () => void this.tick().catch(e => log('google tick failed', { error: String(e) }));
      run();
      const timer = setInterval(run, 30_000);
      signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    },
  };
}
