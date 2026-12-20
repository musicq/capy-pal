/**
 * `pnpm chat`: talk to the agent in the terminal, through the same gateway as a chat app and against a real model
 * (DEEPSEEK_API_KEY). The thread is kept in ./data/pglite between runs; `--fresh` starts from an empty one in memory.
 */
import { createLlm } from './agent/llm.ts';
import { createWeb } from './agent/web.ts';
import { webTools } from './agent/builtin/web.ts';
import { createTerminal } from './channels/terminal.ts';
import { createComputer } from './computer.ts';
import { loadConfig } from './config.ts';
import { createGateway } from './gateway/gateway.ts';
import { createScheduler } from './gateway/scheduler.ts';
import { openDb } from './store/db.ts';
import { createStore } from './store/index.ts';

const [command, ...flags] = process.argv.slice(2);
if (command !== 'chat') {
  console.error('usage: pnpm chat [--fresh] [--verbose]');
  process.exit(command ? 1 : 0);
}

const config = loadConfig();
const fresh = flags.includes('--fresh');
const verbose = flags.includes('--verbose');
const { db, close } = await openDb(
  fresh ? {} : { url: config.databaseUrl, dataDir: config.dataDir, computers: config.computers.map(createComputer) },
);
const store = createStore(db);
// the terminal is one person: the first computer is theirs
const computers = config.computers.slice(0, 1).map(createComputer);
const down = await computers[0]?.health();
console.error(
  !computers.length
    ? '[No computer configured (COMPUTER_URLS, COMPUTER_TOKEN_1): the agent has no shell this time]'
    : down
      ? `[Can't reach the computer: ${down}]`
      : `[Computer: ${config.computers[0]!.url}]`,
);
const gateway = createGateway({
  store,
  llm: createLlm(),
  channels: [createTerminal()],
  computers,
  privateWebOrigin: config.web.publicUrl,
  tools: config.deepseekKey ? webTools(createWeb({ apiKey: config.deepseekKey })) : [],
  admits: () => true,
  log: (line, detail) => {
    if (verbose || /failed|threw/.test(line)) console.error(`[${line}] ${detail ? JSON.stringify(detail) : ''}`);
  },
});
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
createScheduler({ store, gateway, everyMs: 2_000 }).start(stop.signal);
// resolves when the terminal closes (/exit, Ctrl-D, or the end of piped input)
await gateway.start(stop.signal);
await gateway.idle();
stop.abort();
await close();
