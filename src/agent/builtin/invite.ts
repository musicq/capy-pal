/**
 * Letting someone else in (DESIGN.md §6). A deployment is one person's, but a household may share it: the owner asks
 * for a link in the conversation and passes it on. Whoever opens it becomes a user of their own: their own thread,
 * memory, reminders and computer. Nothing is shared between the two.
 *
 * Only the owner has this tool. The gate lets it run when the owner asked for it themself; a mail or a web page
 * can't make one (tools.ts: `grant`).
 */
import { fail, ok, type Tool, type ToolContext } from '../tools.ts';

export const INVITE_TOOL = 'invite';
export const INVITE_TTL_MS = 7 * 24 * 3_600_000;

/** Makes an invitation: the link to pass on (or, where the app has no such links, the code to send), or why not. */
export type Invite = (
  ctx: ToolContext,
) => Promise<
  { link?: string; code: string; /** older unused invitations that gave way */ voided?: number } | { refused: string }
>;

export function inviteTool(invite: Invite): Tool {
  return {
    spec: {
      name: INVITE_TOOL,
      description:
        "When the user wants someone else to be able to use this assistant too (family, someone they live with), make an invite. The person who joins is a separate user, with their own conversation, memory, reminders and computer; neither of them can see the other's. An invite works once and is valid for 7 days. Use this only when the user asks to invite someone.",
      inputSchema: { type: 'object', properties: {} },
      risk: 'grant',
    },
    async run(ctx) {
      const made = await invite(ctx);
      if ('refused' in made) return fail(made.refused);
      const gone = made.voided
        ? `\nSeats are limited, so ${made.voided} older invite(s) that were sent but never used are now void; tell the user that too.`
        : '';
      return ok(
        (made.link
          ? `Invite link: ${made.link}\nSend this link to the user exactly as it is, for them to pass on; the other person opens it and taps Start to join. The link works once and is valid for 7 days.`
          : `Invite code: ${made.code}\nSend this code to the user exactly as it is, for them to pass on; the other person joins by sending it to this assistant as their first message. It works once and is valid for 7 days.`) +
          gone,
      );
    },
  };
}
