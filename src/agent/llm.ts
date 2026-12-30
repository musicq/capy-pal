/**
 * Model layer: pi-ai with only the providers we use, a model per purpose, and usage in our own shape. Only this file
 * and loop.ts import pi. Brought over from capy's `bot/llm` without its gateway and billing headers.
 */
import {
  createModels,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Model,
  type Provider,
  type ThinkingLevel,
} from '@earendil-works/pi-ai';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import type { StreamFn } from '@earendil-works/pi-agent-core';

/** What a model call is for; each purpose has its own model and thinking level. */
export type Purpose = 'interactive' | 'background' | 'summary';

export type Thinking = 'off' | 'low' | 'high';

export interface Route {
  provider: string;
  model: string;
  thinking: Thinking;
}

/** Capy's routes as of 2026-11: all on deepseek-flash, thinking harder when the user is waiting on the answer. */
export const DEFAULT_ROUTES: Record<Purpose, Route> = {
  interactive: { provider: 'deepseek', model: 'deepseek-flash', thinking: 'high' },
  background: { provider: 'deepseek', model: 'deepseek-flash', thinking: 'low' },
  // folding the earlier conversation into a note: once every few days per user, worth a little thought
  summary: { provider: 'deepseek', model: 'deepseek-flash', thinking: 'low' },
};

export interface LlmOptions {
  routes?: Partial<Record<Purpose, Route>>;
  /** API keys by provider id. A provider without one here reads its usual environment variable (DEEPSEEK_API_KEY). */
  apiKeys?: Record<string, string>;
  /** Providers to register instead of the built-in ones (tests register pi's faux provider). */
  providers?: Provider[];
}

export interface ResolvedRoute {
  model: Model<Api>;
  thinking: Thinking;
}

/** One model's share of a turn. */
export interface ModelUsage {
  provider: string;
  model: string;
  calls: number;
  input: number;
  cacheRead: number;
  output: number;
  reasoning: number;
}

export interface Llm {
  route(purpose: Purpose): ResolvedRoute;
  /** The stream function the loop calls; it adds the provider's API key. */
  stream: StreamFn;
}

export function createLlm(options: LlmOptions = {}): Llm {
  const models = createModels();
  for (const provider of options.providers ?? [deepseekProvider()]) models.setProvider(provider);
  const routes = { ...DEFAULT_ROUTES, ...options.routes };
  const apiKeys = options.apiKeys ?? {};
  return {
    route(purpose) {
      const r = routes[purpose];
      const model = models.getModel(r.provider, r.model);
      if (!model) throw new Error(`unknown model ${r.provider}/${r.model} for ${purpose}`);
      return { model, thinking: r.thinking };
    },
    stream(model, context, opts) {
      const apiKey = apiKeys[model.provider];
      return models.streamSimple(model, context, apiKey ? { ...opts, apiKey } : opts);
    },
  };
}

export function toPiThinking(t: Thinking): ThinkingLevel | undefined {
  return t === 'off' ? undefined : t;
}

/** Adds one model call to the per-model totals of a turn. */
export function addUsage(totals: ModelUsage[], m: AssistantMessage): void {
  let row = totals.find(t => t.provider === m.provider && t.model === m.model);
  if (!row) {
    row = { provider: m.provider, model: m.model, calls: 0, input: 0, cacheRead: 0, output: 0, reasoning: 0 };
    totals.push(row);
  }
  row.calls += 1;
  row.input += m.usage.input;
  row.cacheRead += m.usage.cacheRead;
  row.output += m.usage.output;
  row.reasoning += m.usage.reasoning ?? 0;
}

/** Adds usage already counted per model to other totals. */
export function mergeUsage(totals: ModelUsage[], more: ModelUsage[]): void {
  for (const m of more) {
    const row = totals.find(t => t.provider === m.provider && t.model === m.model);
    if (!row) {
      totals.push({ ...m });
      continue;
    }
    row.calls += m.calls;
    row.input += m.input;
    row.cacheRead += m.cacheRead;
    row.output += m.output;
    row.reasoning += m.reasoning;
  }
}

/**
 * How a provider's content filter shows in pi's error: it cut the answer short (the finish reason), or DeepSeek turned
 * the request down at the door.
 */
const FILTERED = /finish_reason: content_filter|Content Exists Risk/i;

/**
 * One answer to one prompt, without tools: the text and what it cost, or why there is none. `filtered`: the provider's
 * content filter refused it, so asking the same again won't help.
 */
export async function complete(
  llm: Llm,
  purpose: Purpose,
  request: { system: string; prompt: string },
  signal?: AbortSignal,
): Promise<{ text: string; usage: ModelUsage[]; error?: string; filtered?: boolean }> {
  const { model, thinking } = llm.route(purpose);
  const context = normalizeContext({
    systemPrompt: request.system,
    messages: [{ role: 'user', content: request.prompt, timestamp: Date.now() }],
  });
  const message = await (await llm.stream(model, context, { reasoning: toPiThinking(thinking), signal })).result();
  const usage: ModelUsage[] = [];
  addUsage(usage, message);
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    const error = message.errorMessage ?? message.stopReason;
    return { text: '', usage, error, filtered: message.stopReason === 'error' && FILTERED.test(error) };
  }
  const text = message.content.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('');
  return { text, usage };
}
