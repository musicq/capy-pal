/**
 * What the agent keeps on its mind for the user (DESIGN.md §4): a few things going on now (a trip being planned, a
 * boss they are stuck on, a price they are waiting for), each one line it rewrites as the thing moves on and drops
 * when it is over. Its own time starts from here instead of from nothing.
 */
import { localSlot } from '../../lib/time.ts';
import type { Store } from '../../store/index.ts';
import { fail, ok, str, type Tool } from '../tools.ts';

export const MAX_THREADS = 12;
export const MAX_THREAD = 200;
export const MIND_KEEP_TOOL = 'mind_keep';
export const MIND_DROP_TOOL = 'mind_drop';

export function mindTools(store: Store): Tool[] {
  return [
    {
      spec: {
        name: MIND_KEEP_TOOL,
        description:
          "Add a line to your own list of what's on your mind, or rewrite one. It's for things still going on that will change in a while and are worth looking back at: what it is, where it stands now, what change would be worth telling the user. With an id it rewrites that line (there's news, or you just looked); without one it adds a new line. Lasting preferences and circumstances don't go here; use memory_save.",
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: `The whole line, at most ${MAX_THREAD} characters` },
            id: {
              type: 'string',
              description: 'Which line to rewrite, as listed under "What\'s on your mind"; leave out to add a new line',
            },
          },
          required: ['text'],
        },
        risk: 'reversible_write',
      },
      async run(ctx, args) {
        const text = str(args.text);
        const id = str(args.id);
        if (!text) return fail('Nothing to note down.');
        if (text.length > MAX_THREAD)
          return fail(`Too long: a line is at most ${MAX_THREAD} characters. Make it shorter.`);
        if (id)
          return (await store.rewriteThread(ctx.userId, id, text, ctx.now))
            ? ok('Rewritten.')
            : fail(`No such line: ${id}`);
        if ((await store.threads(ctx.userId)).length >= MAX_THREADS)
          return fail(
            `The list already has ${MAX_THREADS} lines. First remove one that's over with mind_drop, then add this.`,
          );
        const t = await store.addThread(ctx.userId, text, ctx.now);
        return ok(`Noted (${t.id}).`);
      },
    },
    {
      spec: {
        name: MIND_DROP_TOOL,
        description: "Remove a line from your list of what's on your mind: it's over, or the user no longer cares.",
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string', description: 'The line\'s id, as listed under "What\'s on your mind"' } },
          required: ['id'],
        },
        risk: 'reversible_write',
      },
      async run(ctx, args) {
        const id = str(args.id);
        if (!id) return fail('No line given.');
        return (await store.dropThread(ctx.userId, id)) ? ok('Removed.') : fail(`No such line: ${id}`);
      },
    },
  ];
}

/** The list as a turn sees it: each line with its id and the local day it was last written. */
export async function mindSection(store: Store, userId: string, timezone?: string | null): Promise<string | undefined> {
  const rows = await store.threads(userId);
  if (!rows.length) return undefined;
  const tz = timezone ?? 'UTC';
  return rows.map(t => `- ${t.text} (${t.id}, written ${localSlot(t.updatedAt, tz).date.slice(5)})`).join('\n');
}
