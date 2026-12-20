/**
 * Saying something unasked. In a turn the agent gave itself (DESIGN.md §4) plain model text stays off the user's
 * phone, so that thinking aloud never reaches them; this is the deliberate way to speak when there is no page to hand
 * over. Only offered in turns where nobody wrote.
 */
import { fail, ok, str, type Tool, type ToolContext } from '../tools.ts';

export const TELL_TOOL = 'tell';

export function tellTool(send: (ctx: ToolContext, text: string) => Promise<boolean>): Tool {
  return {
    spec: {
      name: TELL_TOOL,
      description:
        "Say something to the user unasked: when you woke on your own with something to tell them and no web page to hand over, use this. text is the message they'll get as it is, a sentence or two, the way a friend would write, without explaining why you're speaking now. To give them a public page you checked, use share_page. Sending ends the turn.",
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: 'What to send them, one complete message' } },
        required: ['text'],
      },
      risk: 'reversible_write',
      backgroundOnly: true,
    },
    async run(ctx, args) {
      const text = str(args.text);
      if (!text) return fail('Nothing to say.');
      return (await send(ctx, text)) ? ok('Sent.') : fail('Not sent.');
    },
  };
}
