import { describe, expect, it } from 'vitest';
import { webTools } from '../src/agent/builtin/web.ts';
import type { ToolContext } from '../src/agent/tools.ts';
import { createWeb } from '../src/agent/web.ts';

const ctx: ToolContext = { userId: 'u1', turnId: 't1', key: 't1:0:0', background: false, now: new Date() };

/** DeepSeek's two endpoints, answering from a script and keeping what they were asked. */
function fakeDeepseek(answer: (tool: string, body: Record<string, unknown>) => { status?: number; body: unknown }) {
  const asked: { tool: string; body: Record<string, unknown>; key: string | null }[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const tool = String(url).split('/').pop()!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    asked.push({ tool, body, key: new Headers(init?.headers).get('authorization') });
    const a = answer(tool, body);
    return Response.json(a.body, { status: a.status ?? 200 });
  }) as typeof fetch;
  const [search, read] = webTools(createWeb({ apiKey: 'k', fetch: send }));
  return { asked, search: search!, read: read! };
}

describe('web tools', () => {
  it('searches with the model key and lists what came back as outside content', async () => {
    const web = fakeDeepseek(() => ({
      body: {
        results: [
          {
            title: 'Beating the Frost Wraith',
            url: 'https://example.com/a',
            site_name: 'Game Guides',
            date: '2026-10-28T16:00:00+00:00',
            summary: 'line one\nline two',
          },
          { title: 'no link, does not count', summary: 'x' },
        ],
      },
    }));
    expect(web.search.spec).toMatchObject({ name: 'web_search', risk: 'read', external: true });
    const got = await web.search.run(ctx, { query: ' frost wraith boss guide ', question: 'my parry keeps failing' });
    expect(web.asked).toEqual([
      {
        tool: 'search',
        body: { query: 'frost wraith boss guide', count: 8, ori_question: 'my parry keeps failing' },
        key: 'Bearer k',
      },
    ]);
    expect(got.isError).toBeFalsy();
    // the day is said as it is in China, and a summary is one line
    expect(got.content).toContain(
      '1. Beating the Frost Wraith\n   Game Guides · 2026-10-29 · https://example.com/a\n   line one line two',
    );
    expect(got.content).not.toContain('no link, does not count');
  });

  it('says so when nothing was found, and why when the service refuses', async () => {
    let status = 200;
    const web = fakeDeepseek(() => ({ status, body: status === 200 ? { results: [] } : { error: { message: 'no' } } }));
    expect((await web.search.run(ctx, { query: 'x' })).content).toContain('No results on the web');
    status = 402;
    expect(await web.search.run(ctx, { query: 'x' })).toMatchObject({ isError: true, content: /out of credit/ });
    status = 429;
    expect(await web.search.run(ctx, { query: 'x' })).toMatchObject({
      isError: true,
      content: /Too many web requests/,
    });
    expect(await web.search.run(ctx, { query: '  ' })).toMatchObject({
      isError: true,
      content: 'A search query is needed.',
    });
  });

  it('reads a long page a stretch at a time without asking for it twice', async () => {
    const page = 'w'.repeat(8_000) + 'the end';
    const web = fakeDeepseek(() => ({ body: { title: 'Guide', content: page } }));
    const first = await web.read.run(ctx, { url: 'https://example.com/guide' });
    expect(first.content).toContain('8007 characters in all; this is characters 1–8000; to read on, use offset=8000');
    const rest = await web.read.run(ctx, { url: 'https://example.com/guide', offset: 8000 });
    expect(rest.content.endsWith('the end')).toBe(true);
    expect(web.asked).toHaveLength(1);
    // someone else's read of the same page is their own request
    await web.read.run({ ...ctx, userId: 'u2' }, { url: 'https://example.com/guide' });
    expect(web.asked).toHaveLength(2);
  });

  it('refuses addresses that are not plain public pages, and a page with nothing in it', async () => {
    const web = fakeDeepseek(() => ({ body: { title: '', content: '' } }));
    for (const url of ['file:///etc/passwd', 'https://me:pw@example.com/', 'not a url'])
      expect(await web.read.run(ctx, { url })).toMatchObject({ isError: true });
    expect(web.asked).toHaveLength(0);
    expect(await web.read.run(ctx, { url: 'https://example.com/empty' })).toMatchObject({
      isError: true,
      content: /Couldn't read anything from this page/,
    });
  });
});
