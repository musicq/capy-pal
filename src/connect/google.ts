/**
 * Google as the assistant talks to it (DESIGN.md §8): the OAuth web flow and the API calls each connector
 * needs. Plain `fetch`, no SDK. Nothing here knows about users, the store or the agent.
 *
 * The keys this hands back (a refresh token, access tokens) stay in the assistant process; they never go to an
 * agent's computer.
 */
import { createHash, randomBytes } from 'node:crypto';

/** a minute and a bit in all: Gmail's tightest limit is counted per minute */
const RETRY_AFTER_MS = [2_000, 4_000, 8_000, 16_000, 32_000];
/** Gmail says "slow down" with a 429, or with a 403 carrying one of these reasons */
const SLOW_DOWN = ['rateLimitExceeded', 'userRateLimitExceeded'];

/** Why Google refused, in its own words: `reason: message`, as far as the answer says. */
async function whyNot(res: Response): Promise<{ reason: string; text: string }> {
  const body = (await res
    .clone()
    .json()
    .catch(() => undefined)) as
    | { error?: { message?: string; status?: string; errors?: { reason?: string }[] } }
    | undefined;
  const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? '';
  return { reason, text: [reason, body?.error?.message].filter(Boolean).join(': ').slice(0, 300) };
}

/** read, send and label mail; no permanent deletion */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

export const SERVICES = {
  gmail: { label: 'Gmail', scope: GMAIL_SCOPE },
  calendar: { label: 'Google Calendar', scope: 'https://www.googleapis.com/auth/calendar.events.owned' },
  drive: { label: 'Google Drive', scope: 'https://www.googleapis.com/auth/drive.readonly' },
  contacts: { label: 'Google Contacts', scope: 'https://www.googleapis.com/auth/contacts.readonly' },
  tasks: { label: 'Google Tasks', scope: 'https://www.googleapis.com/auth/tasks' },
} as const;
export type Service = keyof typeof SERVICES;
export const serviceNames = Object.keys(SERVICES) as Service[];
export const grantedServices = (scopes: string) =>
  serviceNames.filter(s => scopes.split(/\s+/).includes(SERVICES[s].scope));

export const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
const ENDPOINTS = {
  gmail: 'https://gmail.googleapis.com/gmail/v1/users/me',
  calendar: 'https://www.googleapis.com/calendar/v3',
  drive: 'https://www.googleapis.com/drive/v3',
  sheets: 'https://sheets.googleapis.com/v4/spreadsheets',
  contacts: 'https://people.googleapis.com/v1',
  tasks: 'https://tasks.googleapis.com/tasks/v1',
  account: 'https://www.googleapis.com/oauth2/v2',
};
export type GoogleApi = ReturnType<Google['api']>;

/** One path component, never a relative path or a query. */
export function segment(id: string) {
  if (!id || id === '.' || id === '..') throw new Error('Not a valid Google ID.');
  return encodeURIComponent(id);
}

export const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  /** where Google sends the browser back to: `<PUBLIC_URL>/oauth/google/callback`, registered with the OAuth client */
  redirectUri: string;
  fetch?: typeof fetch;
  authUrl?: string;
  tokenUrl?: string;
  revokeUrl?: string;
  apiUrl?: string;
}

export interface Tokens {
  accessToken: string;
  expiresAt: Date;
  /** only on the first exchange */
  refreshToken?: string;
  scopes: string;
}

/** The provider said no for good: the user took the access back, or the refresh token ran out. */
export class Revoked extends Error {}
/** A call Google answered with an error status. */
export class GoogleError extends Error {
  readonly status: number;
  /** Google's own word for why (`rateLimitExceeded`, `forbidden`…), when it gave one */
  readonly reason: string;
  constructor(status: number, message: string, reason = '') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
  /** asked for too much too fast: the same call works later */
  get slowDown(): boolean {
    return this.status === 429 || SLOW_DOWN.includes(this.reason);
  }
}

/** A Gmail message as the API returns it with `format=full`: only what is read here. */
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  payload?: GmailPart;
}
export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

export interface Gmail {
  profile(): Promise<{ emailAddress: string; historyId: string }>;
  /** ids of messages matching a Gmail search, newest first */
  list(query: string, max: number): Promise<string[]>;
  /** undefined when the message is gone */
  get(id: string): Promise<GmailMessage | undefined>;
  /** ids of messages that arrived after `cursor`, and the cursor to ask from next time; undefined when `cursor` is too old */
  added(cursor: string): Promise<{ ids: string[]; cursor: string } | undefined>;
  send(raw: string, threadId?: string): Promise<{ id: string; threadId: string }>;
  modify(id: string, add: string[], remove: string[]): Promise<void>;
  attachment(messageId: string, attachmentId: string): Promise<Uint8Array>;
}

export type Google = ReturnType<typeof createGoogle>;

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export function createGoogle(options: GoogleOptions) {
  const http = options.fetch ?? fetch;
  const authUrl = options.authUrl ?? 'https://accounts.google.com/o/oauth2/v2/auth';
  const tokenUrl = options.tokenUrl ?? 'https://oauth2.googleapis.com/token';
  const revokeUrl = options.revokeUrl ?? 'https://oauth2.googleapis.com/revoke';

  async function token(form: Record<string, string>): Promise<Tokens> {
    const res = await http(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret, ...form }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      if (body.error === 'invalid_grant') throw new Revoked(String(body.error_description ?? 'invalid_grant'));
      throw new GoogleError(res.status, `token: ${String(body.error ?? res.status)}`);
    }
    return {
      accessToken: String(body.access_token),
      expiresAt: new Date(Date.now() + Number(body.expires_in ?? 3600) * 1000),
      ...(typeof body.refresh_token === 'string' && { refreshToken: body.refresh_token }),
      scopes: String(body.scope ?? ''),
    };
  }

  function apiFor(service: keyof typeof ENDPOINTS, accessToken: (fresh?: boolean) => Promise<string>) {
    const endpoint = new URL(ENDPOINTS[service]);
    const api = (options.apiUrl ?? endpoint.origin) + endpoint.pathname.replace(/\/$/, '');
    async function call(path: string, init: RequestInit = {}): Promise<Response> {
      const ask = async (fresh: boolean) =>
        http(`${api}${path}`, {
          ...init,
          headers: { authorization: `Bearer ${await accessToken(fresh)}`, ...init.headers },
          signal: AbortSignal.timeout(60_000),
        });
      let res = await ask(false);
      // asked too fast, or Google stumbled: wait a little and ask again
      for (const waitMs of RETRY_AFTER_MS) {
        const slowDown = res.status === 429 || (res.status === 403 && SLOW_DOWN.includes((await whyNot(res)).reason));
        // A server error on a write may mean it already succeeded (a sent invitation or new task).
        if (!slowDown && (res.status < 500 || (init.method && init.method !== 'GET'))) break;
        await res.body?.cancel();
        await new Promise(done => setTimeout(done, waitMs));
        res = await ask(false);
      }
      // the token in hand may have been cut short: once more with a new one before calling the access lost
      if (res.status === 401) res = await ask(true);
      if (res.status === 401) throw new Revoked(`${service} answered 401`);
      return res;
    }
    const refused = async (res: Response, path: string) => {
      const why = await whyNot(res);
      return new GoogleError(
        res.status,
        `${service} ${path.split('?')[0]}: ${res.status} ${why.text}`.trim(),
        why.reason,
      );
    };
    async function json<T>(path: string, init?: RequestInit): Promise<T> {
      const res = await call(path, init);
      if (!res.ok) throw await refused(res, path);
      return (await res.json()) as T;
    }
    return { call, json, refused };
  }

  return {
    /** Where to send the browser to ask the user. `state` comes back with them. */
    consentUrl(state: string, challenge: string, scopes: string): string {
      const q = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        response_type: 'code',
        scope: scopes,
        // a refresh token, and a new one every time they connect
        access_type: 'offline',
        prompt: 'consent',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      return `${authUrl}?${q}`;
    },

    api: apiFor,

    exchange: (code: string, verifier: string) =>
      token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: options.redirectUri }),

    refresh: (refreshToken: string) => token({ grant_type: 'refresh_token', refresh_token: refreshToken }),

    /** Tells Google the access is over. Best effort: the connection is forgotten here either way. */
    async revoke(refreshToken: string): Promise<void> {
      await http(revokeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refreshToken }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {});
    },

    /**
     * Gmail with whatever access token `accessToken` hands out when asked (it refreshes when it must; `fresh` asks
     * for one that was not used before).
     */
    gmail(accessToken: (fresh?: boolean) => Promise<string>): Gmail {
      const { call, json, refused } = apiFor('gmail', accessToken);

      return {
        profile: () => json('/profile'),

        async list(query, max) {
          const ids: string[] = [];
          let pageToken: string | undefined;
          do {
            const q = new URLSearchParams({ q: query, maxResults: String(Math.min(500, max - ids.length)) });
            if (pageToken) q.set('pageToken', pageToken);
            const page = await json<{ messages?: { id: string }[]; nextPageToken?: string }>(`/messages?${q}`);
            ids.push(...(page.messages ?? []).map(m => m.id));
            pageToken = page.nextPageToken;
          } while (pageToken && ids.length < max);
          return ids.slice(0, max);
        },

        async get(id) {
          const res = await call(`/messages/${encodeURIComponent(id)}?format=full`);
          if (res.status === 404) return undefined;
          if (!res.ok) throw await refused(res, '/messages/get');
          return (await res.json()) as GmailMessage;
        },

        async added(cursor) {
          const ids = new Set<string>();
          let next = cursor;
          let pageToken: string | undefined;
          do {
            const q = new URLSearchParams({ startHistoryId: cursor, historyTypes: 'messageAdded' });
            if (pageToken) q.set('pageToken', pageToken);
            const res = await call(`/history?${q}`);
            // Gmail keeps about a week of history: an older cursor is answered 404
            if (res.status === 404) return undefined;
            if (!res.ok) throw await refused(res, '/history');
            const page = (await res.json()) as {
              history?: { messagesAdded?: { message: { id: string } }[] }[];
              historyId?: string;
              nextPageToken?: string;
            };
            for (const h of page.history ?? []) for (const a of h.messagesAdded ?? []) ids.add(a.message.id);
            if (page.historyId) next = page.historyId;
            pageToken = page.nextPageToken;
          } while (pageToken);
          return { ids: [...ids], cursor: next };
        },

        send: (raw, threadId) => json('/messages/send', post({ raw, ...(threadId && { threadId }) })),

        async modify(id, add, remove) {
          await json(`/messages/${encodeURIComponent(id)}/modify`, post({ addLabelIds: add, removeLabelIds: remove }));
        },

        async attachment(messageId, attachmentId) {
          const a = await json<{ data: string }>(
            `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
          );
          return new Uint8Array(Buffer.from(a.data, 'base64url'));
        },
      };
    },
  };
}
