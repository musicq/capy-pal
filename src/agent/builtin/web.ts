/**
 * web_search and web_fetch (src/agent/web.ts). Both only read public pages, so the gate lets them run; what they
 * return is outside content, and a turn that read one is tainted.
 */
import { fail, ok, str, type Tool } from '../tools.ts';
import { pageText, resultsText, WebError, type Web } from '../web.ts';

export const WEB_SEARCH_TOOL = 'web_search';
export const WEB_FETCH_TOOL = 'web_fetch';

/** a chat turn shares its context with the conversation: a long page is read a stretch at a time */
const PAGE_CHARS = 8_000;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const told = async (run: () => Promise<string>) => {
  try {
    return ok(await run());
  } catch (e) {
    if (e instanceof WebError) return fail(e.message);
    throw e;
  }
};

export function webTools(web: Web): Tool[] {
  return [
    {
      spec: {
        name: WEB_SEARCH_TOOL,
        description:
          'Search the web for public information: news, guides, prices, events, products and shops, technical docs. Use it for the latest on something, or a specific fact you are unsure of; do not use curl on your own computer to scrape search engines, they block it. Results are a title, source, date, link and summary; when the summary is not enough, read that page with web_fetch. The query can use site:domain, "exact phrase", -excluded, after:2026-01-01 and before:…, up to 128 characters. Every search is charged: think before you search; one question usually takes one or two searches, not the same search reworded over and over.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The search query, up to 128 characters' },
            count: { type: 'integer', minimum: 1, maximum: 20, description: 'How many results, 8 by default' },
            question: {
              type: 'string',
              description:
                "The user's original question (up to 128 characters), to help the search understand what's meant",
            },
          },
          required: ['query'],
        },
        risk: 'read',
        external: true,
      },
      run: (ctx, args) =>
        told(async () => {
          const query = str(args.query) ?? '';
          const results = await web.search(query, { count: num(args.count), question: str(args.question) }, ctx.signal);
          return resultsText(query, results);
        }),
    },
    {
      spec: {
        name: WEB_FETCH_TOOL,
        description:
          'Read the text of a public web page, usually a link web_search gave you or one the user sent. Long pages come back in parts: read on with offset; reading further into the same page within 15 minutes is not charged again. Pages behind a login cannot be read; to download a file (PDF, image, spreadsheet), use curl on your own computer.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'A URL starting with http or https' },
            offset: { type: 'integer', minimum: 0, description: 'The character to start reading at, 0 by default' },
          },
          required: ['url'],
        },
        risk: 'read',
        external: true,
      },
      run: (ctx, args) =>
        told(async () => {
          const url = str(args.url) ?? '';
          return pageText(url, await web.fetch(ctx.userId, url, ctx.signal), num(args.offset) ?? 0, PAGE_CHARS);
        }),
    },
  ];
}
