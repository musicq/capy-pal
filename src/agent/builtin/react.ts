/**
 * A reaction on the user's message instead of words: 👍 for "got it" says enough and adds no message to read.
 * The gateway knows which message and which chat app, and so which emoji that app can show; this tool only carries
 * the choice. The schema names no emoji: the list differs by app and is told in the turn's prompt, so the tools stay
 * the same everywhere.
 */
import { fail, ok, str, type Tool } from '../tools.ts';

export const REACT_TOOL = 'react';

/** Puts the reaction on the latest message the turn is reading. A string says why it couldn't. */
export type React = (turnId: string, emoji: string) => Promise<string | undefined>;

export function reactTool(react: React): Tool {
  return {
    spec: {
      name: REACT_TOOL,
      description:
        "Put an emoji reaction on the message the user just sent. Two ways to use it: along with a reply (when their message carries a feeling), with alone false and what you have to say written in this step or right after; or a reaction alone with no reply (they say thanks, ok, or just mm, and there's nothing left to say), with alone true, which ends the turn. When they tell you about something, grumble, share how they feel or ask a question, they're waiting for you to say something: not alone. One reaction per turn. Which emoji are available is in the notes at the start of this turn.",
      inputSchema: {
        type: 'object',
        properties: {
          emoji: { type: 'string', description: 'One emoji, e.g. 👍' },
          alone: {
            type: 'boolean',
            description: "true: just the reaction, no words. false: you'll reply to them too.",
          },
        },
        required: ['emoji', 'alone'],
      },
      risk: 'reversible_write',
    },
    async run(ctx, args) {
      const emoji = str(args.emoji);
      if (!emoji) return fail('No emoji given.');
      const why = await react(ctx.turnId, emoji);
      if (why) return fail(why);
      return ok(
        args.alone === true
          ? 'Reacted.'
          : "Reacted. If you haven't written what you have to say to them yet, write it now; if you have, there's no need to say it again.",
      );
    },
  };
}
