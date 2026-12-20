import { afterEach, describe, expect, it } from 'vitest';
import type { Fetched } from '../src/channel.ts';
import type { Computer, ExecResult } from '../src/computer.ts';
import { transcribeTimeoutMs } from '../src/gateway/media.ts';
import {
  answer,
  calls,
  fakeChannel,
  fauxToolCall,
  lastSaid,
  sent,
  startApp,
  toolResultsIn,
  type App,
} from './helpers.ts';

let app: App;
afterEach(async () => {
  await app?.stop();
  app = undefined as unknown as App;
});

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

/** A computer that keeps files in memory and answers the media commands the way the real scripts do. */
function fakeComputer(answers: { transcribe?: string; sheet?: string; length?: number } = {}) {
  const files = new Map<string, Uint8Array>();
  const commands: string[] = [];
  /** how long each command was given */
  const limits = new Map<string, number | undefined>();
  const done = (output: string, exitCode = 0): ExecResult => ({ exitCode, output, timedOut: false, truncated: false });
  const computer: Computer = {
    async exec(command, options) {
      commands.push(command);
      limits.set(command.split(' ')[0]!, options?.timeoutMs);
      if (command.startsWith('ffprobe ')) return done(answers.length === undefined ? '' : `${answers.length}\n`);
      const out = / '([^']+)'$/.exec(command)?.[1];
      if (command.startsWith('to-jpeg ')) {
        files.set(out!, JPEG);
        return done('');
      }
      if (command.startsWith('video-sheet ')) {
        files.set(out!, JPEG);
        return done(answers.sheet ?? 'duration=14.0 frames=9 grid=3x3 every=1.6 audio=yes\n');
      }
      if (command.startsWith('transcribe '))
        return answers.transcribe === undefined ? done('boom', 1) : done(answers.transcribe);
      return done('');
    },
    async put(path, bytes) {
      files.set(path, bytes);
    },
    async get(path) {
      const f = files.get(path);
      if (!f) throw new Error(`No such file: ${path}`);
      return f;
    },
    health: async () => undefined,
  };
  return { computer, files, commands, limits };
}

/** A chat app that carries media: `sends` is what its user's attachments hold. */
function mediaChannel(sends: Record<string, Fetched>) {
  const chat = fakeChannel('fake', { media: true });
  chat.channel.fetch = async ref => {
    const f = sends[ref];
    if (!f) throw new Error('gone');
    return f;
  };
  return chat;
}

/** The pictures a request carried, as base64. */
const picturesIn = (ctx: unknown) =>
  [...JSON.stringify(ctx).matchAll(/"type":"image","data":"([^"]+)"/g)].map(m => m[1]);

const write = (
  chat: ReturnType<typeof fakeChannel>,
  text: string,
  attachments: { kind: any; ref: string; name?: string; durationS?: number }[],
) =>
  chat.raw({
    kind: 'text',
    channel: 'fake',
    address: 'u1',
    dedupe: `d-${Math.random()}`,
    at: Date.parse('2026-11-29T02:03:04Z'),
    externalId: `x-${Math.random()}`,
    text,
    attachments,
  });

describe('what the user sends besides text', () => {
  it('shows the model a picture, keeps the original on the computer, and counts the turn as having read something', async () => {
    const pc = fakeComputer();
    const chat = mediaChannel({ p1: { bytes: new Uint8Array([9, 9]), name: 'photo.png' } });
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([answer('It is an invoice.'), answer('The one just now was an invoice.')]);
    await write(chat, 'What is this?', [{ kind: 'image', ref: 'p1' }]);
    await app.gateway.idle();

    expect(pc.files.get('inbox/20261129T020304-1-photo.png')).toEqual(new Uint8Array([9, 9]));
    const first = app.model.requests[0]!;
    expect(picturesIn(first)).toEqual([b64(JPEG)]);
    expect(sent(first)).toContain('What is this?');
    expect(sent(first)).toContain('which you can see directly. The original is at ~/inbox/20261129T020304-1-photo.png');

    // later turns carry the words, not the picture: the path is there to look again
    await chat.write('What was that one just now?');
    await app.gateway.idle();
    const later = app.model.requests[1]!;
    expect(picturesIn(later)).toEqual([]);
    expect(sent(later)).toContain('~/inbox/20261129T020304-1-photo.png');
    const user = await app.store.userAt('fake', 'u1');
    const turns = await app.db.query.turns.findMany({ where: (t, { eq }) => eq(t.userId, user!.id) });
    expect(turns.map(t => t.tainted).toSorted()).toEqual([false, true]);
  });

  it('hears a voice note as what the user said', async () => {
    const pc = fakeComputer({
      transcribe: '# language=en duration=6.5\n[0:00] Tomorrow at eight\n[0:03] remind me about the meeting\n',
    });
    const chat = mediaChannel({ v1: { bytes: new Uint8Array([1]), name: 'voice.oga' } });
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([answer('OK, eight tomorrow morning.')]);
    await write(chat, '', [{ kind: 'voice', ref: 'v1' }]);
    await app.gateway.idle();
    expect(lastSaid(app.model.requests[0]!)).toMatch(
      /\] \[Voice message, 7 seconds, transcribed; a word here and there may be wrong\] Tomorrow at eight remind me about the meeting$/,
    );
    // their own voice is their own word: the turn is not tainted by it
    const [turn] = await app.db.query.turns.findMany();
    expect(turn?.tainted).toBe(false);
  });

  it('gives a long recording longer to turn into words, by its length', async () => {
    // a short one waits three minutes at most; twenty minutes of talk, a quarter of an hour; nothing waits longer
    expect(transcribeTimeoutMs(7)).toBe(180_000);
    expect(transcribeTimeoutMs(600)).toBe(480_000);
    expect(transcribeTimeoutMs(7200)).toBe(900_000);

    const pc = fakeComputer({ transcribe: '# language=en duration=600\n[0:00] Meeting notes\n', length: 900 });
    const chat = mediaChannel({
      v1: { bytes: new Uint8Array([1]), name: 'voice.oga' },
      a1: { bytes: new Uint8Array([1]), name: 'talk.mp3' },
    });
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([answer('Got it.'), answer('Got it.')]);
    // the chat app says how long the voice note is
    await write(chat, '', [{ kind: 'voice', ref: 'v1', durationS: 600 }]);
    await app.gateway.idle();
    expect(pc.limits.get('transcribe')).toBe(480_000);
    // it doesn't for a file: the computer measures it
    await write(chat, '', [{ kind: 'audio', ref: 'a1', name: 'talk.mp3' }]);
    await app.gateway.idle();
    expect(pc.limits.get('transcribe')).toBe(690_000);
  });

  it('shows a video as its frames in one picture, with what was said in it', async () => {
    const pc = fakeComputer({ transcribe: '# language=en duration=14.0\n[0:02] hello there\n' });
    const chat = mediaChannel({ c1: { bytes: new Uint8Array([1]), name: 'clip.mp4' } });
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([answer('Someone in the video says hello.')]);
    await write(chat, 'Look at this', [{ kind: 'video', ref: 'c1' }]);
    await app.gateway.idle();
    const req = app.model.requests[0]!;
    expect(picturesIn(req)).toEqual([b64(JPEG)]);
    expect(sent(req)).toContain('9 frames in time order');
    expect(sent(req)).toContain('1.6 seconds apart');
    expect(sent(req)).toContain('[0:02] hello there');
    expect(pc.commands.some(c => c.startsWith("video-sheet 'inbox/20261129T020304-1-clip.mp4'"))).toBe(true);
  });

  it('puts any other file on the computer and says where', async () => {
    const pc = fakeComputer();
    const chat = mediaChannel({ f1: { bytes: new Uint8Array(3000) } });
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([answer('Let me take a look.')]);
    // spaces and brackets become _; letters of any script stay
    await write(chat, '', [{ kind: 'file', ref: 'f1', name: 'Café quote (final).pdf' }]);
    await app.gateway.idle();
    expect(sent(app.model.requests[0]!)).toContain(
      '“Café quote (final).pdf” (3 KB), kept at ~/inbox/20261129T020304-1-Café_quote_final_.pdf',
    );
    expect(pc.files.has('inbox/20261129T020304-1-Café_quote_final_.pdf')).toBe(true);
  });

  it('says so when a download or the transcription fails, and still answers', async () => {
    const pc = fakeComputer();
    const chat = mediaChannel({ v1: { bytes: new Uint8Array([1]) } });
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([answer('That did not come through, send it again?'), answer('I could not make this one out.')]);
    await write(chat, '', [{ kind: 'image', ref: 'missing' }]);
    await app.gateway.idle();
    expect(sent(app.model.requests[0]!)).toContain('it could not be downloaded');
    await write(chat, '', [{ kind: 'voice', ref: 'v1' }]);
    await app.gateway.idle();
    expect(sent(app.model.requests[1]!)).toContain('which could not be transcribed');
  });

  it('without a computer still shows pictures, and says plainly that nothing else opens', async () => {
    const chat = mediaChannel({ p1: { bytes: JPEG, name: 'a.jpg' }, f1: { bytes: new Uint8Array([1]) } });
    app = await startApp({ channels: [chat] });
    app.model.script([answer('I see it.'), answer('I cannot open this one.')]);
    await write(chat, 'Look', [{ kind: 'image', ref: 'p1' }]);
    await app.gateway.idle();
    expect(picturesIn(app.model.requests[0]!)).toEqual([b64(JPEG)]);
    await write(chat, '', [{ kind: 'file', ref: 'f1', name: 'a.zip' }]);
    await app.gateway.idle();
    expect(sent(app.model.requests[1]!)).toContain('but you have no computer to open it on');
  });
});

describe('what the agent sends and looks at', () => {
  it('sends a file from its computer, as the kind its name says, and remembers that it did', async () => {
    const pc = fakeComputer();
    pc.files.set('out/chart.png', new Uint8Array([7, 7, 7]));
    const chat = mediaChannel({});
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([
      // sending is the answer: the model isn't asked to add words to it
      calls(fauxToolCall('send_file', { path: '~/out/chart.png', caption: 'Last week’s trend' })),
      answer('Sent it.'),
    ]);
    await chat.write('Send me the chart');
    await app.gateway.idle();
    const media = chat.out.flatMap(o => (o.out.kind === 'media' ? [o.out] : []));
    expect(media).toEqual([
      {
        kind: 'media',
        media: { kind: 'image', bytes: new Uint8Array([7, 7, 7]), name: 'chart.png' },
        caption: 'Last week’s trend',
      },
    ]);
    await chat.write('Did you send it?');
    await app.gateway.idle();
    expect(sent(app.model.requests.at(-1)!)).toContain('[Sent the user an image: ~/out/chart.png]');
  });

  it('says why when there is no such file', async () => {
    const pc = fakeComputer();
    const chat = mediaChannel({});
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([
      calls(fauxToolCall('send_file', { path: '~/nope.pdf' })),
      answer('That file is not there any more.'),
    ]);
    await chat.write('Send it to me');
    await app.gateway.idle();
    expect(toolResultsIn(app.model.requests[1]!).join('\n')).toContain('No such file');
    expect(chat.out.some(o => o.out.kind === 'media')).toBe(false);
  });

  it('lets the agent look at a picture on its computer', async () => {
    const pc = fakeComputer();
    const chat = mediaChannel({});
    app = await startApp({ channels: [chat], computer: pc.computer });
    app.model.script([calls(fauxToolCall('look', { path: '/home/agent/inbox/old.png' })), answer('It is a cat.')]);
    await chat.write('What was that picture last time?');
    await app.gateway.idle();
    expect(picturesIn(app.model.requests[1]!)).toEqual([b64(JPEG)]);
    expect(pc.commands[0]).toMatch(/^to-jpeg 'inbox\/old\.png' '\.cache\/look\//);
  });
});
