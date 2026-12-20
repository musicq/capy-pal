/**
 * Saying nothing. A turn nobody asked for (new mail came in) often has nothing worth the user's attention; without a
 * way to end in silence a model says something anyway. Only offered in turns where nobody wrote, or the user only
 * put a reaction on something the agent said.
 */
import { ok, type Tool } from '../tools.ts';

export const PASS_TOOL = 'pass';

export const passTool: Tool = {
  spec: {
    name: PASS_TOOL,
    description:
      "When there's nothing new worth telling them, call this and nothing is sent. In a turn on your own time, this is how you end quietly when you have nothing to say; when they only reacted with an emoji and need no reply, end this way too. Reminders the user explicitly asked for, and results of tasks they're waiting on, still get told as usual.",
    inputSchema: { type: 'object', properties: {} },
    risk: 'read',
    backgroundOnly: true,
  },
  run: () => ok('OK, nothing said this time.'),
};
