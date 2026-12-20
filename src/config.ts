/** Everything read from the environment, in one place (`.env.example` lists them). */

export interface Config {
  /** postgres://…; without it the database is PGlite in `dataDir` */
  databaseUrl?: string;
  dataDir: string;
  telegram?: {
    token: string;
    /** Telegram user ids that may use the bot; `*` lets anyone in */
    allow: string[];
  };
  /**
   * The agents' computers (compose.yaml's `computer-1`…), one per user, in the order users get them. Each has a token
   * of its own, so that one computer can never ask another to do something. Without any, the agent has no shell.
   */
  computers: { url: string; token: string }[];
  /** the web door: where it listens, and how the user's browser reaches it (the links handed out start with this) */
  web: { port: number; publicUrl: string };
  /** the OAuth client the owner made at Google (README); without it nobody can connect a Google account */
  google?: { clientId: string; clientSecret: string };
  /** the model's key; DeepSeek's web search and page reading use it too (src/agent/web.ts) */
  deepseekKey?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  // COMPUTER_URLS is a list; the token of the n-th is COMPUTER_TOKEN_n. One without a token doesn't count
  const computers = (env.COMPUTER_URLS ?? '')
    .split(',')
    .map((url, i) => ({ url: url.trim(), token: env[`COMPUTER_TOKEN_${i + 1}`]?.trim() ?? '' }))
    .filter(c => c.url && c.token);
  const port = Number(env.WEB_PORT) || 8788;
  const googleId = env.GOOGLE_CLIENT_ID?.trim();
  const googleSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  const deepseekKey = env.DEEPSEEK_API_KEY?.trim();
  return {
    ...(deepseekKey && { deepseekKey }),
    computers,
    web: { port, publicUrl: (env.PUBLIC_URL?.trim() || `http://localhost:${port}`).replace(/\/+$/, '') },
    ...(googleId && googleSecret && { google: { clientId: googleId, clientSecret: googleSecret } }),
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    dataDir: env.DATA_DIR?.trim() || './data/pglite',
    ...(token && {
      telegram: {
        token,
        allow: (env.TELEGRAM_ALLOW ?? '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
      },
    }),
  };
}

export const log = (line: string, detail?: unknown) =>
  console.error(`${new Date().toISOString()} ${line}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
