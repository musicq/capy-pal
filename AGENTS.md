# capy-pal

An open-source, self-hosted personal AI assistant that you run for yourself: one core agent, chat apps are only adapters, and the agent works in its own container. The design is in [DESIGN.md](DESIGN.md), the only design document; when the code and it disagree, change the document first.

## Layout

- `src/channel.ts`: the whole contract between the core and the chat apps.
- `src/channels/`: one file per chat app. Imports only `channel.ts`.
- `src/gateway/`: recognizing who is who, queueing, delivery, wake-ups when due.
- `src/agent/`: a turn, the model, the gate, built-in tools. Does not import `channels/`.
- `src/computer.ts`, `computer/`: the agent's own computer (a container) and the client that talks to it. Model keys and chat tokens must never enter this container. One per user, never shared (DESIGN.md §6): any code that touches a computer must go from the user to that user's own computer.
- `egress/`: the computers' only way onto the internet. `proxy.mjs` is the egress proxy and lets through only ports 80 and 443 on public addresses; `door.mjs` forwards this host's port 7410 to the first computer. The computers' networks are `internal`; do not give a computer a network that can get out, or a published port (DESIGN.md §6).
- `src/connect/`, `src/web.ts`: the user's own external accounts (Gmail, Google Calendar, Drive, Contacts, Tasks) and the web entry points for account authorization and iPhone pairing. Third-party account tokens live only in the assistant process and the database and must never be written to a computer; every call is made for one user, with that user's own connection and computer (DESIGN.md §8).
- `iphone/shortcut/`: the source the Apple Shortcuts are generated from. The user pairs through their own chat and grants access on the phone, and only summaries of the items they ticked are sent to the server. A configured shortcut contains that user's own revocable upload credential; the server stores only its hash (DESIGN.md §8).
- `src/store/`: tables and queries. After changing `schema.ts`, run `pnpm db:generate --name <name>` to generate the next migration.

## Conventions

- Node 26 runs `.ts` directly; there is no build. Code must be erasable TypeScript (no enum, namespace, parameter properties or decorators).
- Run `pnpm fmt` after changes; before committing, run `pnpm check` (format, lint, types) and `pnpm test`.
- Tests use in-memory PGlite and a scripted model (`test/helpers.ts`); they need no database and no API key.
- Interaction is text, reactions and media only. Do not add buttons, cards or anything else that not every chat app has to the channel interface.
- Every new tool must declare its risk (`src/agent/tools.ts`); a tool that returns content someone else wrote must be marked `external: true`.
- Review text the model reads (`src/agent/soul.ts`, tool descriptions and the words tools return) separately from code: before changing it, think through how the model will read it.

## Running

- `pnpm onboard`: the first run for whoever deploys this. Asks for the DeepSeek key and the bot token and checks each, makes the computers' tokens, writes `.env`, starts everything with Docker and prints the link that makes the assistant theirs (`src/onboard.ts`). Not `pnpm setup`: that is pnpm's own command.
- `pnpm chat`: talk to the agent in the terminal, against the real model (needs `DEEPSEEK_API_KEY`). `--fresh` uses an empty in-memory database.
- `pnpm start`: start the service, connected to whichever chat apps are configured in `.env` (see `.env.example`).
- `docker compose up -d door`: starts only the first agent's computer, the egress proxy, and the forward from this host's `127.0.0.1:7410` to that computer, for the two commands above. `docker compose up -d` runs the assistant, the computers and the egress proxy all in containers (without `door`).
