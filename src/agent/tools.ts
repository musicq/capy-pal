/**
 * Tools as the agent sees them (DESIGN.md §5). A tool says what it risks; the gate decides from that, by code, whether
 * a call runs or waits for the user.
 */
import type { Image } from '../channel.ts';

/**
 * - `read`: looks, changes nothing.
 * - `reversible_write`: changes the user's own things in a way they can take back (a reminder, a memory line).
 * - `send_as_user`: says or sends something to someone else in the user's name (a mail, an invite).
 * - `external`: can't be taken back, or spends money (a payment, a booking).
 * - `delete`: removes something that isn't the agent's own.
 * - `grant`: lets someone or something in (an invitation to use this assistant). The user asking for it is the
 *   consent, so it runs when they asked in a turn that read nothing from outside; anywhere else it waits for them.
 */
export type Risk = 'read' | 'reversible_write' | 'send_as_user' | 'external' | 'delete' | 'grant';

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments */
  inputSchema: Record<string, unknown>;
  risk: Risk;
  /** The outside account this tool acts as. A held send must still have that account at approval. */
  account?: string;
  /** what it returns was written by someone other than the user (a mail, a web page): reading it taints the turn */
  external?: boolean;
  /** only for turns nobody wrote in: a turn the user is waiting on doesn't have it */
  backgroundOnly?: boolean;
}

/** `content` is what the model reads; `isError` marks a failed call, whose content the model still sees. */
export interface ToolResult {
  content: string;
  /** pictures the model sees with `content`; not kept with the call's record, only the text is */
  images?: Image[];
  isError?: boolean;
  /** this very result holds outside content, though the tool's spec doesn't always */
  external?: boolean;
}

export interface ToolContext {
  userId: string;
  turnId: string;
  /** `turnId:step:index`: the same call replayed carries the same key */
  key: string;
  /** nobody wrote in this turn: a reminder came due, an approved action finished */
  background: boolean;
  now: Date;
  signal?: AbortSignal;
}

export interface Tool {
  spec: ToolSpec;
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> | ToolResult;
}

export const ok = (content: string): ToolResult => ({ content });
export const fail = (content: string): ToolResult => ({ content, isError: true });

/** A string argument, trimmed; undefined when absent or not a string. */
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
