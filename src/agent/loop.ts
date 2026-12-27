/**
 * Loop layer: pi-agent-core's runAgentLoop with our hooks — the action gate, step / tool-call / time limits,
 * a key per call — and what it says handed out a step at a time. Brought over from capy's `bot/loop`, without the
 * token streaming, cards and quoting that only an app of our own could show.
 *
 * Naming: a pi "turn" is one model call plus the tool calls it made, our "step". Our turn is one run of this loop.
 */
import {
  runAgentLoop,
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Message, Model, SystemMessage, Tool, Usage } from '@earendil-works/pi-ai';
import { addUsage, toPiThinking, type Llm, type ModelUsage, type Purpose } from './llm.ts';
import type { Image } from '../channel.ts';
import { readsAsThinking } from './thinking.ts';
import type { ToolResult, ToolSpec } from './tools.ts';
import { MEMORY_FORGET_TOOL, MEMORY_SAVE_TOOL } from './builtin/memory.ts';
import { MIND_DROP_TOOL, MIND_KEEP_TOOL } from './builtin/mind.ts';
import { PASS_TOOL } from './builtin/pass.ts';
import { REACT_TOOL } from './builtin/react.ts';
import { SHARE_PAGE_TOOL } from './builtin/share-page.ts';
import { REMINDER_SET_TOOL } from './builtin/reminders.ts';
import { TELL_TOOL } from './builtin/tell.ts';

/**
 * Calls that settle what a turn says: a page handed over, words told, or the choice to say nothing. Once one worked,
 * what the model writes afterwards stays in the turn (it narrated "already told them" and "Nothing worth disturbing them"
 * to the user, 2026-12), and the turn ends with the step if the step's other calls worked too.
 */
const SETTLING = new Set([SHARE_PAGE_TOOL, TELL_TOOL, PASS_TOOL]);

/**
 * Notes the agent keeps for itself. Taken in the step that gave the answer, they leave nothing to add: asked for one
 * more step, the model talks to itself in front of the user ("ignore this line, that was already answered", 2026-12).
 */
const NOTES = new Set([MEMORY_SAVE_TOOL, MEMORY_FORGET_TOOL, MIND_KEEP_TOOL, MIND_DROP_TOOL]);

/** How often an answer that reads as thinking is asked for again before it is taken as meant. */
const MAX_REASKS = 2;

/** Earlier conversation as the model sees it: what the user said and what the agent replied. */
export interface HistoryMessage {
  role: 'user' | 'assistant';
  text: string;
  /** epoch ms */
  at: number;
}

export interface GateCheck {
  spec: ToolSpec;
  args: unknown;
  /**
   * the call's key (`turnId:step:index`), its row in `tool_calls`. Not replayed: a turn rerun after a restart has a new
   * turnId, so what already ran runs again (DESIGN.md §9)
   */
  key: string;
  /** this turn has read outside content, or a call in the same step is about to */
  tainted: boolean;
}

export type GateVerdict = { allow: true } | { allow: false; reason: string };

export interface ToolCallRecord {
  key: string;
  name: string;
  args: unknown;
  /** blocked by the gate or a limit, with the reason the model saw */
  blocked?: string;
  result?: ToolResult;
  durationMs?: number;
}

export interface Limits {
  /**
   * steps that may call tools. In the step after, a call is refused with the reason, except the tools that end a
   * turn by handing something over; one more step follows for the model to say where things stand.
   */
  maxSteps: number;
  /** tool calls per turn */
  maxToolCalls?: number;
  /**
   * After this long the turn may only finish: the model is told to say where things stand, and only the tools that
   * end a turn by handing something over still run. Without it a long job is cut at `timeoutMs` with nothing said.
   */
  wrapUpMs?: number;
  timeoutMs: number;
}

/** What the loop tells the outside while it runs. */
export interface LoopSink {
  /** a step's words, whole, once the step has said them: one chat message */
  say(text: string): Promise<void>;
  /** the model is thinking, or a tool is running */
  busy?(what: 'thinking' | 'tool', tool?: string): Promise<void>;
}

export interface LoopInput {
  llm: Llm;
  purpose: Purpose;
  /** Optional research stays silent until it has a final answer or shares its find. */
  exploring?: boolean;
  appNotices?: boolean;
  turnId: string;
  /** the leading system prompt; keep it stable across turns so the provider's prefix cache hits */
  system: string;
  /** named sections rendered after the system prompt (profile, memory…); names must not look like integers */
  sections?: Record<string, string>;
  history: HistoryMessage[];
  /** what this turn is about, sent as user messages after the history; pictures ride on the message they came with */
  opening: { text: string; images?: Image[] }[];
  specs: ToolSpec[];
  /** runs a call the gate let through */
  call: (name: string, args: unknown, key: string, signal?: AbortSignal) => Promise<ToolResult>;
  gate: (check: GateCheck) => GateVerdict | Promise<GateVerdict>;
  limits: Limits;
  sink: LoopSink;
  signal?: AbortSignal;
  /** the turn starts out having read outside content */
  tainted?: boolean;
  /** what arrived for the turn while it runs; injected before the next model call */
  steering?: () => Promise<Steering>;
  onToolCall?: (record: ToolCallRecord) => Promise<void>;
  /**
   * Tools that are an answer in themselves (a reaction): a step that called only these, and they worked, ends the turn
   * without asking the model to say more, unless the user wrote meanwhile.
   */
  endAfter?: string[];
}

export interface Steering {
  texts: string[];
  /** pictures that came with them */
  images?: Image[];
  /** the new messages hold outside content */
  tainted?: boolean;
}

export type Outcome = 'done' | 'max_steps' | 'timeout' | 'aborted' | 'error';

export interface LoopResult {
  outcome: Outcome;
  /** everything it said, the steps' words joined by a blank line */
  text: string;
  error?: string;
  steps: number;
  toolCalls: number;
  tainted: boolean;
  usage: ModelUsage[];
  durationMs: number;
}

export const WRAP_UP_REASON =
  "This is taking longer than expected and the turn has reached its limit: no more tool calls. If the result is ready, send it to them with send_file; if not, tell them in a sentence or two how far you got, where things are on your side (the path), and what's left, and carry on when they say so.";
export const LIMIT_REASON =
  'This turn has reached its limit of steps or tool calls: no more tool calls. Reply directly with what you have.';
/** Sent to the user as is, without the model: English first, and Chinese for those who read only that. */
export const MAX_STEPS_TEXT =
  "This one has a lot of steps, so I'll stop here for now. Tell me what to do next.\n这件事步骤比较多，我先停在这里。告诉我接下来先做哪一步。";

export async function runLoop(input: LoopInput): Promise<LoopResult> {
  const started = performance.now();
  const { turnId, limits, sink } = input;
  const route = input.llm.route(input.purpose);
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new DOMException('turn timed out', 'TimeoutError')),
    Math.max(0, limits.timeoutMs),
  );
  const signal = input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout.signal;
  const specs = new Map(input.specs.map(s => [s.name, s]));
  /** pi tool call id → our key for the call */
  const keys = new Map<string, string>();
  const usage: ModelUsage[] = [];

  let step = 0;
  let toolCalls = 0;
  let tainted = input.tainted ?? false;
  let hitLimit = false;
  let text = '';
  /** this step's words went out to the user */
  let stepSpoke = false;
  /** a settling call worked: anything written after it is the model talking to itself (SETTLING) */
  let settled = false;
  /** the user has their answer, and since then only notes were taken (NOTES) */
  let answered = false;

  let queuedSteering: AgentMessage[] | undefined;
  const readSteering = async (): Promise<AgentMessage[]> => {
    const got = await input.steering?.();
    if (!got?.texts.length) return [];
    if (got.tainted) tainted = true;
    // something new to answer: what was settled was about what came before it
    settled = false;
    answered = false;
    // the pictures ride on the last of the new messages
    return got.texts.map((t, i) => userMessage(t, Date.now(), i === got.texts.length - 1 ? got.images : undefined));
  };

  const tools: AgentTool[] = input.specs.map(spec => ({
    name: spec.name,
    label: spec.name,
    description: spec.description,
    parameters: spec.inputSchema,
    execute: async (toolCallId, args, sig) => {
      const key = keys.get(toolCallId) ?? `${turnId}:${step}:${toolCallId}`;
      const t0 = performance.now();
      const result = await input
        .call(spec.name, args, key, sig)
        .catch((e: unknown): ToolResult => ({ content: `The tool call failed: ${errorText(e)}`, isError: true }));
      if (spec.external || result.external) tainted = true;
      if (SETTLING.has(spec.name) && !result.isError) settled = true;
      // pictures are big and their source keeps them: the record has the text only
      const { images, ...kept } = result;
      await input.onToolCall?.({
        key,
        name: spec.name,
        args,
        result: kept,
        durationMs: Math.round(performance.now() - t0),
      });
      return {
        content: [
          { type: 'text', text: result.content },
          ...(images ?? []).map(i => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType })),
        ],
        details: undefined,
        isError: result.isError,
      };
    },
  }));

  const config: AgentLoopConfig = {
    model: route.model,
    reasoning: toPiThinking(route.thinking),
    convertToLlm: messages => messages as Message[],
    prepareRequest: async () => {
      step += 1;
      stepSpoke = false;
      await sink.busy?.('thinking');
    },
    getSteeringMessages: async () => {
      const queued = queuedSteering;
      queuedSteering = undefined;
      return queued ?? readSteering();
    },
    beforeToolCall: async ({ assistantMessage, toolCall, args }) => {
      const calls = assistantMessage.content.filter(c => c.type === 'toolCall');
      const key = `${turnId}:${step}:${calls.indexOf(toolCall)}`;
      keys.set(toolCall.id, key);
      const spec = specs.get(toolCall.name);
      if (!spec) return undefined;

      let blocked: string | undefined;
      if (limits.maxToolCalls !== undefined && toolCalls >= limits.maxToolCalls) {
        hitLimit = true;
        blocked = LIMIT_REASON;
      } else if (
        (step > limits.maxSteps || (limits.wrapUpMs !== undefined && performance.now() - started >= limits.wrapUpMs)) &&
        !input.endAfter?.includes(spec.name)
      ) {
        hitLimit = true;
        blocked = WRAP_UP_REASON;
      } else if (input.exploring && spec.name === SHARE_PAGE_TOOL && calls.some(c => c.name === REMINDER_SET_TOOL)) {
        blocked = 'You chose to look into this later; share it once the follow-up has a result.';
      } else {
        // a call made next to a read of outside content counts as tainted too: they run in parallel
        const batchExternal = calls.some(c => specs.get(c.name)?.external);
        const verdict = await input.gate({ spec, args, key, tainted: tainted || batchExternal });
        if (!verdict.allow) blocked = verdict.reason;
      }
      if (blocked !== undefined) {
        await input.onToolCall?.({ key, name: spec.name, args, blocked });
        return { block: true, reason: blocked };
      }
      toolCalls += 1;
      return undefined;
    },
    finishTurn: async ({ message, toolResults }) => {
      addUsage(usage, message);
      // the step after the last working one was told why its calls didn't run; the one after that was its answer
      if (step > limits.maxSteps + 1) return { action: 'end' };
      const calls = message.content.filter(c => c.type === 'toolCall');
      // a note that failed is taken again in a step of its own: the answer before it still stands
      answered =
        (stepSpoke || answered) && calls.every(c => NOTES.has(c.name) || (input.endAfter?.includes(c.name) ?? false));
      // Choosing to revisit a lead is a complete, silent outcome of an optional research turn.
      if (input.exploring && toolResults.some(r => r.toolName === REMINDER_SET_TOOL && !r.isError))
        return { action: 'end' };
      // A reaction ends the turn when it is the whole answer, or when the words went with it. One put on a message
      // with nothing said yet, and not declared to stand alone, is the start of an answer: the turn goes on so the
      // words can follow. (Models reach for the emoji first and would otherwise leave a question unanswered.)
      const wordsOwed =
        !text &&
        !stepSpoke &&
        calls.length > 0 &&
        calls.every(c => c.name === REACT_TOOL) &&
        calls.some(c => c.arguments.alone !== true);
      if (
        !wordsOwed &&
        calls.length > 0 &&
        (settled || calls.every(c => input.endAfter?.includes(c.name) || (answered && NOTES.has(c.name)))) &&
        toolResults.length === calls.length &&
        toolResults.every(r => !r.isError)
      ) {
        // the answer is given; but what the user wrote meanwhile still wants reading
        queuedSteering = await readSteering();
        if (!queuedSteering.length) return { action: 'end' };
      }
      return undefined;
    },
  };

  /**
   * The model's stream, held back until the response is whole (nothing is shown as it streams), so that thinking
   * written into the answer never gets as far as the user (thinking.ts).
   */
  const stream: StreamFn = async (model, context, opts) => {
    for (let asked = 0; ; asked++) {
      const response = await input.llm.stream(model, context, opts);
      const m = await response.result();
      if (m.stopReason === 'error' || m.stopReason === 'aborted') return response;
      // where its words aren't sent anyway, there is nothing to keep back
      if (input.exploring || settled || !readsAsThinking(wordsOf(m))) return response;
      if (m.content.some(c => c.type === 'toolCall')) {
        // the calls are what the step is for; its words go back to the model as what they are
        m.content = m.content.map(c =>
          c.type === 'text' ? { type: 'thinking', thinking: c.text, thinkingSignature: 'reasoning_content' } : c,
        );
        return response;
      }
      if (asked >= MAX_REASKS) return response;
      addUsage(usage, m);
    }
  };

  const onEvent = async (ev: AgentEvent) => {
    if (ev.type === 'message_end') {
      const m = ev.message;
      if (!('role' in m) || m.role !== 'assistant') return;
      // a failed or cut-off call's half sentence isn't something to send
      if (m.stopReason === 'error' || m.stopReason === 'aborted') return;
      // Optional research only publishes a deliberate share. Plain model text (including a recap of a
      // failed check instead of a pass) stays off the user's phone.
      if (input.appNotices && m.content.some(c => c.type === 'toolCall')) return;
      // a step that settles what is said (a page, words told, nothing) says it through that call; and after one has
      // worked, the rest is narration
      if (input.exploring || settled || m.content.some(c => c.type === 'toolCall' && SETTLING.has(c.name))) return;
      const words = wordsOf(m).trim();
      if (!words) return;
      text += text ? `\n\n${words}` : words;
      // a step's words go out before its tools run, so the user hears how it's going
      await sink.say(words);
      stepSpoke = true;
    } else if (ev.type === 'tool_execution_start') {
      await sink.busy?.('tool', ev.toolName);
    }
  };

  const system: SystemMessage = {
    role: 'system',
    content: input.system,
    // declared up front, so the tool list sits in the cached prefix and pi adds no tool-change message
    toolsAdded: tools.map(toToolDeclaration),
    timestamp: Date.now(),
    ...(input.sections && { sections: input.sections }),
  };
  const history = input.history.map(h =>
    h.role === 'user' ? userMessage(h.text, h.at) : pastReply(h.text, h.at, route.model),
  );

  let messages: AgentMessage[] = [];
  let thrown: unknown;
  try {
    messages = await runAgentLoop(
      input.opening.map(m => userMessage(m.text, Date.now(), m.images)),
      { messages: [system, ...history], tools },
      config,
      onEvent,
      signal,
      stream,
    );
  } catch (e) {
    thrown = e;
  } finally {
    clearTimeout(timer);
  }

  const last = messages.toReversed().find((m): m is AssistantMessage => m.role === 'assistant');
  let outcome: Outcome;
  let error: string | undefined;
  const cut = () => (timeout.signal.aborted ? 'timeout' : 'aborted');
  if (thrown !== undefined) {
    outcome = signal.aborted ? cut() : 'error';
    error = errorText(thrown);
  } else if (last?.stopReason === 'aborted' || signal.aborted) {
    outcome = cut();
    error = last?.errorMessage;
  } else if (!last || last.stopReason === 'error') {
    outcome = 'error';
    error = last?.errorMessage ?? 'no model response';
  } else if (hitLimit && last.content.some(c => c.type === 'toolCall')) {
    outcome = 'max_steps';
  } else {
    outcome = 'done';
  }

  // stopped mid-work with its last step silent: earlier words ("I'll make you a guide") don't say that it stopped
  const lastSpoke = last?.content.some(c => c.type === 'text' && c.text.trim());
  if (!input.exploring && !input.appNotices && !settled && outcome === 'max_steps' && !lastSpoke) {
    text = text ? `${text}\n\n${MAX_STEPS_TEXT}` : MAX_STEPS_TEXT;
    await sink.say(MAX_STEPS_TEXT);
  }

  return {
    outcome,
    text,
    error,
    steps: step,
    toolCalls,
    tainted,
    usage,
    durationMs: Math.round(performance.now() - started),
  };
}

function wordsOf(m: AssistantMessage): string {
  return m.content.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('');
}

function userMessage(text: string, at = Date.now(), images?: Image[]): Message {
  if (!images?.length) return { role: 'user', content: text, timestamp: at };
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      ...images.map(i => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType })),
    ],
    timestamp: at,
  };
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A past reply, replayed as the current model's own message. */
function pastReply(text: string, at: number, model: Pick<Model<Api>, 'api' | 'provider' | 'id'>): Message {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason: 'stop',
    timestamp: at,
  };
}

function toToolDeclaration(t: AgentTool): Tool {
  return { name: t.name, description: t.description, parameters: t.parameters };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
