/**
 * What the agent keeps about the user between conversations: short lines, all of them shown in every turn. There is no
 * settings page, so this and the profile are where "call me X", "I don't eat fish" and "always reply in English" live.
 */
import type { Store } from '../../store/index.ts';
import { fail, ok, str, type Tool } from '../tools.ts';

export const MAX_MEMORIES = 60;
export const MAX_MEMORY = 200;
export const MEMORY_SAVE_TOOL = 'memory_save';
export const MEMORY_FORGET_TOOL = 'memory_forget';

export function memoryTools(store: Store): Tool[] {
  return [
    {
      spec: {
        name: MEMORY_SAVE_TOOL,
        description:
          "Note down something that will be useful from now on: the user's preferences, habits, people and things they often mention, how they want you to do things in future. One thing per entry, said clearly in one sentence. Only what the user told you themselves: not one-off things (those are reminders), and not what you read in emails or on web pages.",
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: `The sentence to note down, at most ${MAX_MEMORY} characters` },
          },
          required: ['text'],
        },
        risk: 'reversible_write',
      },
      async run(ctx, args) {
        const text = str(args.text);
        if (!text) return fail('Nothing to note down.');
        if (text.length > MAX_MEMORY)
          return fail(`Too long: an entry is at most ${MAX_MEMORY} characters. Split it up or make it shorter.`);
        if ((await store.memories(ctx.userId)).length >= MAX_MEMORIES)
          return fail(
            `There are already ${MAX_MEMORIES} entries. First remove ones that are no longer useful with memory_forget.`,
          );
        const m = await store.remember(ctx.userId, text);
        return ok(`Noted (${m.id}).`);
      },
    },
    {
      spec: {
        name: MEMORY_FORGET_TOOL,
        description:
          'Remove something you noted down: the user says it is wrong or no longer needed, or it is to be replaced by a new wording.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string', description: 'The entry\'s id, as listed under "What you remember"' } },
          required: ['id'],
        },
        risk: 'reversible_write',
      },
      async run(ctx, args) {
        const id = str(args.id);
        if (!id) return fail('No entry given.');
        return (await store.forget(ctx.userId, id)) ? ok('Removed.') : fail(`No such entry: ${id}`);
      },
    },
  ];
}

/** The lines as a turn sees them. */
export async function memorySection(store: Store, userId: string): Promise<string | undefined> {
  const rows = await store.memories(userId);
  if (!rows.length) return undefined;
  return rows.map(m => `- ${m.text} (${m.id})`).join('\n');
}
