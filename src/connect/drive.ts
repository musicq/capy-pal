import { createHash } from 'node:crypto';
import { fail, str, type Tool } from '../agent/tools.ts';
import type { Computer } from '../computer.ts';
import { segment, type GoogleApi } from './google.ts';
import { safeName } from './mail.ts';
import { outside, pageToken, spec, stringField } from './tool-spec.ts';

const native = 'application/vnd.google-apps.';
const sheet = native + 'spreadsheet';
const doc = native + 'document';
const slides = native + 'presentation';
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_FILE = 50 * 1024 * 1024;
const idField = stringField('The file ID from a Drive search result');
interface FileInfo {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  capabilities?: { canDownload?: boolean };
}

async function fileInfo(api: GoogleApi, id: string) {
  const path = '/files/' + segment(id);
  const file = await api.json<FileInfo>(
    path + '?supportsAllDrives=true&fields=id,name,mimeType,size,capabilities(canDownload)',
  );
  if (file.capabilities?.canDownload === false)
    throw new Error('The file’s owner has restricted downloading or exporting.');
  return { file, path };
}

async function bytes(api: GoogleApi, path: string) {
  const res = await api.call(path);
  if (!res.ok) throw await api.refused(res, path);
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (Number(res.headers.get('content-length')) > MAX_FILE) {
    await res.body?.cancel();
    throw new Error('The file is over 50 MiB.');
  }
  if (res.body)
    for await (const part of res.body) {
      total += part.length;
      if (total > MAX_FILE) throw new Error('The file is over 50 MiB.');
      chunks.push(part);
    }
  return Buffer.concat(chunks, total);
}

const exportPath = (path: string, mime: string) => path + '/export?' + new URLSearchParams({ mimeType: mime });
const blobPath = (path: string) => path + '?alt=media&supportsAllDrives=true';

function smallRange(range: string) {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/i.exec(range);
  if (!m) return false;
  const col = (s: string) => [...s.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const cols = col(m[3] ?? m[1]!) - col(m[1]!) + 1;
  const rows = Number(m[4] ?? m[2]) - Number(m[2]) + 1;
  return rows > 0 && cols > 0 && rows * cols <= 1000;
}

export function driveTools(
  drive: GoogleApi,
  sheets: GoogleApi,
  computerOf: () => Promise<Computer | undefined>,
): Tool[] {
  return [
    {
      spec: spec(
        'drive_search',
        'Search the names and full text of the user’s Drive files by one keyword. Results include file IDs, to read or download next.',
        { query: stringField('Keyword'), pageToken },
        ['query'],
      ),
      async run(_ctx, args) {
        const query = str(args.query);
        if (!query) return fail('A search keyword is needed.');
        const term = query.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
        const q = new URLSearchParams({
          q: `trashed = false and (name contains '${term}' or fullText contains '${term}')`,
          fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,webViewLink)',
          pageSize: '25',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
        });
        if (str(args.pageToken)) q.set('pageToken', str(args.pageToken)!);
        const page = await drive.json<{ files?: FileInfo[]; nextPageToken?: string; incompleteSearch?: boolean }>(
          `/files?${q}`,
        );
        return outside({
          nextPageToken: page.nextPageToken,
          incompleteSearch: page.incompleteSearch,
          files: page.files ?? [],
        });
      },
    },
    {
      spec: spec(
        'drive_read',
        'Read a Google Doc, Slides deck or text file; continue long text with offset. A spreadsheet returns its sheet names and cells, by default A1:L30 of the first sheet.',
        {
          id: idField,
          sheet: stringField('Sheet name'),
          range: stringField('A1 range within the sheet, at most 1000 cells'),
          offset: {
            type: 'integer',
            minimum: 0,
            description: 'Where in the text to start, the nextOffset of the previous result',
          },
        },
        ['id'],
      ),
      async run(_ctx, args) {
        const { file, path } = await fileInfo(drive, str(args.id) ?? '');
        if (file.mimeType === sheet) {
          const root = '/' + segment(file.id);
          const meta = await sheets.json<{ sheets?: { properties: { title: string } }[] }>(
            root + '?fields=sheets(properties(title))',
          );
          const titles = meta.sheets?.map(s => s.properties.title) ?? [];
          const title = str(args.sheet) ?? titles[0];
          if (!title || !titles.includes(title)) return outside({ message: 'No such sheet', sheets: titles });
          const range = str(args.range) ?? 'A1:L30';
          if (!smallRange(range)) return fail('Give an A1 range within the sheet, at most 1000 cells, e.g. B2:E20.');
          const address = "'" + title.replaceAll("'", "''") + "'!" + range;
          const data = await sheets.json<{ values?: unknown[][] }>(root + '/values/' + segment(address));
          return outside({ sheets: titles, range: address, values: data.values ?? [] });
        }
        const isExport = file.mimeType === doc || file.mimeType === slides;
        if (
          !isExport &&
          !file.mimeType.startsWith('text/') &&
          !['application/json', 'application/xml'].includes(file.mimeType)
        )
          return fail('This file type needs drive_download; open it on your computer.');
        const offset = args.offset ?? 0;
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
          return fail('offset must be a non-negative integer.');
        const body = (await bytes(drive, isExport ? exportPath(path, 'text/plain') : blobPath(path))).toString('utf8');
        const end = Math.min(body.length, offset + 12_000);
        return {
          content: JSON.stringify({
            name: file.name,
            nextOffset: end < body.length ? end : undefined,
            text: body.slice(offset, end),
          }),
          external: true,
        };
      },
    },
    {
      spec: spec(
        'drive_download',
        'Save a Drive file to the user’s own assistant computer. Docs and Slides export as PDF, spreadsheets as an XLSX with every sheet. When the user wants the file, then send the returned path with send_file.',
        { id: idField },
        ['id'],
      ),
      async run(_ctx, args) {
        const computer = await computerOf();
        if (!computer)
          return fail(
            'This user has no assistant computer, so files can’t be saved or sent. Use drive_read, or give them the Drive link.',
          );
        const { file, path } = await fileInfo(drive, str(args.id) ?? '');
        let source = blobPath(path),
          ext = '';
        if (file.mimeType.startsWith(native)) {
          if (![sheet, doc, slides].includes(file.mimeType)) return fail('This Google file type can’t be exported.');
          ext = file.mimeType === sheet ? '.xlsx' : '.pdf';
          source = exportPath(path, file.mimeType === sheet ? xlsx : 'application/pdf');
        } else if (Number(file.size) > MAX_FILE) return fail('The file is over 50 MiB.');
        const key = createHash('sha256').update(file.id).digest('hex').slice(0, 16);
        const originalExt = /\.[a-z0-9]{1,12}$/i.exec(file.name)?.[0] ?? '';
        const stem = !ext && originalExt ? file.name.slice(0, -originalExt.length) : file.name;
        const dest = `drive/${key}/${safeName(stem, 60) || 'file'}${ext || originalExt}`;
        await computer.put(dest, await bytes(drive, source));
        return { content: `Saved to ~/${dest}`, external: true };
      },
    },
  ];
}
