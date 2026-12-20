import { isIP } from 'node:net';
import { fail, ok, str, type Tool, type ToolContext } from '../tools.ts';

export const SHARE_PAGE_TOOL = 'share_page';

/**
 * A link the agent hands over unasked comes from pages it read, and a page can try to plant one. The user is the
 * last check, so the address they see has to be the one they'd land on: these hide it.
 */
const SHORTENERS = new Set([
  'bit.ly',
  't.co',
  'tinyurl.com',
  'goo.gl',
  'ow.ly',
  'is.gd',
  'buff.ly',
  'rebrand.ly',
  'cutt.ly',
  'shorturl.at',
  'lnkd.in',
  't.cn',
  'dwz.cn',
  'url.cn',
  'suo.im',
]);
const MAX_URL = 300;

/** Only a deliberately shared public page can ask the chat app to fetch a preview. */
export function sharePageTool(
  send: (ctx: ToolContext, text: string, url: string) => Promise<string | undefined>,
  privateWebOrigin?: string,
): Tool {
  const privateHost = privateWebOrigin && new URL(privateWebOrigin).hostname;
  return {
    spec: {
      name: SHARE_PAGE_TOOL,
      description:
        'Hand the current user a public page you checked. text is your recommendation to them, usually a sentence or two on why you picked it; the tool sends this text first, then the link on its own. The two messages are the complete answer, so just fill in the parameters. Good for events, products, articles. Private files, invites, sign-in and pairing links go in plain text.',
      inputSchema: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description:
              "The complete answer the user sees first. Say what's most worth seeing, with one specific detail you verified, so they get something out of it even without opening the link.",
          },
          url: { type: 'string', description: 'The full HTTPS URL of the public page you actually checked' },
        },
        required: ['text', 'url'],
      },
      risk: 'reversible_write',
    },
    async run(ctx, args) {
      const raw = str(args.url);
      const text = str(args.text);
      if (!text) return fail('Write a line to share with the user.');
      if (!raw || !URL.canParse(raw)) return fail('A full web address is needed.');
      const url = new URL(raw);
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        !host.includes('.') ||
        isIP(host) ||
        host === privateHost ||
        // what the user sees must be where it goes: no other port, no look-alike spelling, no address that hides
        // the real one behind a redirect, and nothing too long to read
        url.port ||
        host.split('.').some(label => label.startsWith('xn--')) ||
        SHORTENERS.has(host.replace(/^www\./, '')) ||
        url.href.length > MAX_URL ||
        /(?:^|\.)(?:localhost|local|internal|ts\.net|t\.me|telegram\.me|accounts\.google\.com|drive\.google\.com|docs\.google\.com|mail\.google\.com)$/.test(
          host,
        ) ||
        /\/(?:connect|oauth|authorize|invite|iphone\/pair)(?:\/|$)/i.test(url.pathname) ||
        Array.from(url.searchParams.keys()).some(k =>
          /token|secret|signature|password|credential|auth|^(?:key|code|state|start|sig)$/i.test(k),
        ) ||
        url.hash.includes('=')
      )
        return fail("This address isn't suitable for a public preview; if the user needs it, give it in plain text.");
      const error = await send(ctx, text, url.href);
      return error ? fail(error) : ok('The recommendation and the link were both sent.');
    },
  };
}
