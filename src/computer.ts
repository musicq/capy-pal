/**
 * The agent's computer, from the outside (DESIGN.md §6): a container of its own that the assistant reaches over HTTP
 * (computer/runner.mjs). The assistant holds the keys and the conversation; the computer holds neither.
 */

export interface ExecResult {
  exitCode: number;
  /** stdout and stderr together, in the order written */
  output: string;
  timedOut: boolean;
  /** the command printed more than the computer keeps */
  truncated: boolean;
}

export interface Computer {
  exec(command: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>;
  /** Writes a file under the home directory (`inbox/a.jpg`), making the folders it needs. */
  put(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Reads a file from under the home directory. Throws when it isn't there. */
  get(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Whether it answers at all; a string says why not. */
  health(): Promise<string | undefined>;
}

export interface ComputerOptions {
  url: string;
  token: string;
  fetch?: typeof fetch;
}

export function createComputer(options: ComputerOptions): Computer {
  const http = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');
  return {
    async exec(command, { timeoutMs = 30_000, signal } = {}) {
      // the computer enforces the command's own limit; this one only covers a computer that stopped answering
      const giveUp = AbortSignal.timeout(timeoutMs + 10_000);
      const res = await http(`${base}/exec`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
        body: JSON.stringify({ command, timeoutMs }),
        signal: signal ? AbortSignal.any([signal, giveUp]) : giveUp,
      });
      if (!res.ok) throw new Error(`computer answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return (await res.json()) as ExecResult;
    },
    async put(path, bytes, signal) {
      const res = await http(`${base}/files?path=${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${options.token}` },
        body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
        signal: signal ?? AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`computer answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    },
    async get(path, signal) {
      const res = await http(`${base}/files?path=${encodeURIComponent(path)}`, {
        headers: { authorization: `Bearer ${options.token}` },
        signal: signal ?? AbortSignal.timeout(120_000),
      });
      if (res.status === 404) throw new Error(`No such file: ${path}`);
      if (!res.ok) throw new Error(`computer answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    async health() {
      try {
        const res = await http(`${base}/health`, { signal: AbortSignal.timeout(3_000) });
        return res.ok ? undefined : `computer answered ${res.status}`;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },
  };
}
