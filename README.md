# capy-pal

A personal assistant that lives in your chat app, self-hosted and just for you. One core agent; Telegram is the first chat app connected to it. The agent has a computer of its own (a container) where it looks things up, runs commands and keeps files. You can send it images, voice messages, videos and files, and it can send files back; voice is transcribed on that computer with a local Whisper, so no extra key is needed. The agent answers in whatever language you write to it in; the chat phrases below are only examples. The design is in [DESIGN.md](DESIGN.md).

## Setup

You need Node 26, pnpm and Docker.

```bash
pnpm install
pnpm onboard
```

`pnpm onboard` asks for the two things only you can get, and checks each with the service that issued it:

- a DeepSeek API key, from https://platform.deepseek.com/api_keys. Web search and page reading use it too (DeepSeek's Search and Fetch APIs, CNY 5 per 1,000 successful requests), so there is nothing else to set up.
- a Telegram bot token: in Telegram, message @BotFather and send `/newbot`.

It makes a long random token for each computer, takes a Google OAuth client if you have one ([Connect a Google account](#connect-a-google-account)), and writes everything to `.env`. Then it offers to start it all with Docker; once the assistant is up, it prints a link. Open the link in Telegram and tap Start, and the assistant is yours. Run it again whenever you like: it checks what `.env` has, and Enter keeps it.

To fill in `.env` by hand instead, copy `.env.example` to `.env` and set `DEEPSEEK_API_KEY`, `TELEGRAM_BOT_TOKEN`, and a long random string for each of the two computers in `COMPUTER_TOKEN_1` and `_2`. One command makes those two (delete the empty `COMPUTER_TOKEN_1=` and `COMPUTER_TOKEN_2=` lines first):

```bash
for i in 1 2; do echo "COMPUTER_TOKEN_$i=$(openssl rand -hex 24)"; done >> .env
```

## Try it in the terminal

```bash
docker compose up -d door
pnpm chat --fresh
```

`door` brings up the first computer (`computer-1`) and the proxy it uses to reach the internet (`egress`), and connects this host's `127.0.0.1:7410` to that computer: the computer's network has no way out, so it can't publish a port itself. When you're done, close this opening with `docker compose rm -sf door`.

Just type to send a message; `/react 👍` reacts to the agent's last message; `/file <path> [caption]` sends a file (images, voice and video all work); `/exit` quits. You can chat without starting the computer, but then the agent has no shell and can't open any attachment except images.

Building the `computer` image the first time takes a few minutes: it downloads ffmpeg and a speech recognition model of about 460 MB.

## Connect Telegram

`pnpm onboard` does all of this. By hand:

1. In Telegram, find @BotFather, send `/newbot`, follow the prompts to name the bot, and put the token you get into `TELEGRAM_BOT_TOKEN` in `.env`.
2. `docker compose up -d` (the assistant and the computers all run in containers), or `docker compose up -d door` plus `pnpm start` (the assistant runs directly on this host).
3. Check the logs: `docker compose logs assistant`. The first start prints a link; open it in Telegram and tap Start, and the assistant is yours. The link works only once.

After that, anyone else who messages the bot only gets a reply saying it is open to invited users only.

## Let your household use it

Tell the assistant "Invite my partner". It replies with a one-time link; forward it to them, they open it and tap Start, and they're in. Everyone is completely separate: each has their own conversation, memory, reminders and computer, and nobody can see anyone else's.

The compose file has two computers, one per person, so by default at most two people; an unused one takes almost no resources. For more, add a block as described at the top of `compose.yaml`.

It uses long polling, so it needs no public address; any always-on computer can run it. Data is in the `assistant-data` volume (`./data/pglite` when running directly on the host); the files on each person's computer are in that person's own `computer-home-N` volume.

## Let it go and look on its own

Tell Capy which city you're in. Capy gets up to 3 chances a day to act on its own: when to wake up, what to look into for you, and whether to tell you afterwards are all its own call, with no fixed times. On a day it hasn't scheduled anything, the system places one for it at some point between 9:00 and 21:00 local time. When it finds something worth telling you, it tells you, and can also send the public source page on its own. If you haven't said anything for three days in a row, it stops reaching out until you speak again, and then adds a line about the important things you missed in those days. If you don't want it reaching out unasked, just say "Don't reach out on your own". For prices or events that are only announced a few days later, Capy can also book itself a separate check on that day.

## Connect a Google account

Once connected, the assistant can find and read your mail, draft and send mail for you (it shows you before sending), and tells you about important new mail on its own. Mail is stored under `~/mail/` on your own computer; the Google authorization stays only in the assistant process. Everyone connects their own.

The same Google account can also connect the services below. Each person can pick them individually, or connect several at once.

| Service | What you can do in chat | API to enable in Google Cloud | Data access scope (prefix `https://www.googleapis.com/auth/` omitted) |
|---|---|---|---|
| Gmail | Search mail, read mail, send mail | Gmail API | `gmail.modify` |
| Google Calendar | Check the primary calendar, create events, invite attendees; get a reminder in chat 10 minutes before a meeting, and conflicts within the next 24 hours | Google Calendar API | `calendar.events.owned` |
| Google Drive | Search files, read documents and cells of a given sheet, send files back to the chat | Google Drive API, Google Sheets API | `drive.readonly` |
| Google Contacts | Look up contacts by name, nickname or email | People API | `contacts.readonly` |
| Google Tasks | View lists and to-dos, create to-dos, mark them done or reopen them | Google Tasks API | `tasks` |

**Already connected Gmail**: keep the existing project, OAuth client and redirect URI. Enable the APIs you want, add the matching scopes from the table plus `https://www.googleapis.com/auth/userinfo.email` under "Data access", restart the updated service (`docker compose up -d --build assistant` for a Compose deployment), then tell the assistant "Connect Google Calendar and Drive too". Open the same authorization link and tick the services to keep and to add. The assistant keeps the sync progress for the same email address.

**First-time setup**:

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project.
2. "APIs & Services" → "Library": enable the APIs from the table that you want to use.
3. "Google Auth Platform" → "Get started": fill in the app name and your email, choose "External" as the audience, agree to the data policy, and create. Then add the matching full scopes under "Data access". When connecting Calendar, Drive, Contacts or Tasks, also add `https://www.googleapis.com/auth/userinfo.email` so the account can be identified.
4. The "Audience" page decides how long an authorization lasts. Pick one:
   - **Stay in "Testing"**: under "Test users", add the Gmail address of everyone who will connect their mail. It works right away, but authorization expires after 7 days; when it does, the assistant tells you to connect again.
   - **Publish to "In production"**: authorization lasts. Google first requires a homepage URL and a privacy policy URL on the "Branding" page, with their domain added under "Authorized domains"; only after saving can you click "Publish app". After publishing, the page says the app needs verification; you can ignore that: it works without submitting it for review, the consent screen just shows an extra "unverified" warning, and it's limited to 100 users. Anyone who connected while it was in testing has to disconnect and reconnect once after publishing to get a long-lived authorization.
5. "Clients" → "Create client", with type "Web application". Under "Authorized redirect URIs", enter `<PUBLIC_URL>/oauth/google/callback` (see below).
6. Put the client ID and secret you get into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, then run `docker compose up -d`. The secret is shown only once, when the client is created, and is gone once you close the dialog, so download or copy it first.

`PUBLIC_URL` is the address your browser uses to reach this assistant; authorization links start with it:

- **Only clicking links on the machine running the assistant**: nothing to change. The default is `http://localhost:8788`; the redirect URI is `http://localhost:8788/oauth/google/callback`.
- **Clicking links on your phone**: Google only accepts HTTPS with a real domain. If you have Tailscale, run `tailscale serve --bg --https=8443 http://127.0.0.1:8788` on that machine, set `PUBLIC_URL` to `https://<machine-name>.<tailnet>.ts.net:8443`, and enter the redirect URI to match. Then only devices in your tailnet can open it.

After running `pnpm start` or the Compose services, say "Connect my Gmail" or "Connect my Google Calendar, Drive, Contacts and Tasks" in chat, click the link it gives you, and approve with your own Google account. The consent screen shows a "Google hasn't verified this app" warning; click "Advanced" → "Go to … (unsafe)". Every app you create yourself gets this.

Once connected you can just say "Set up a meeting tomorrow 3:00–3:30 pm and invite Alex from my contacts", "Send me the latest budget sheet from Drive" or "Add groceries to Google Tasks". Meetings with other attendees are confirmed under the same rules as sending mail. Drive files are downloaded to your own assistant computer only when you ask; spreadsheets come back as XLSX, Google Docs and Slides as PDF. Without an assistant computer you can still search files and read documents and spreadsheets. Disconnecting the whole Google connection revokes every service connected for that account.

## Connect your own iPhone

Users sync the calendars, incomplete reminders, daily steps or sleep duration they choose to Capy with the iPhone Shortcuts app. The server only receives the data; it tells whose data is whose by each person's pairing credential.

1. In **your own private chat with the assistant** (Telegram, for example), say "Connect my iPhone with Shortcuts", and open the link it gives you on the iPhone. The server's `PUBLIC_URL` has to be an HTTPS address the phone can reach; you can reuse the Google setup.
2. Tick the items to share. After confirming, copy your personal configuration and download **Capy-Sync** from the page. Open it from Files → Downloads and paste the configuration into the import question. If you choose app notifications, the page offers a template of the same name that already includes the notification trigger. Only ever share the unconfigured template.
3. Unlock the iPhone, run Capy-Sync once, and allow access and sending when asked. Go back to the pairing page to see the server's receipt. You can also ask in chat "Has my iPhone synced?".
4. From iOS 27, app notifications are an option. On the pairing page tap "Open Capy-Sync to pick apps"; in the notification card at the top, tap the blue text after "from", or +, to pick apps, then tap › to open Automation. After the first new notification arrives, the page shows a separate notification receipt. New notifications are delivered straight to `~/app-notifications/` on that person's own computer; the relay database keeps only the file identifier and the time. Capy's background model reads the file and can remind you right away, pick a later time for a digest, or stay quiet. Recognizable verification codes are skipped before forwarding. Reminders received in chat are stored like ordinary messages.
5. To sync calendar, reminders or health on a schedule, in Shortcuts → Automation → Time of Day pick a daily time, choose "Run Immediately", and have it run Capy-Sync.

When maintaining the template, run `python3 iphone/shortcut/build.py --notifications`; the build reads the signed package back with Apple's importer and compares the triggers, actions and import questions one by one before it replaces the file. The signer on older macOS drops the notification trigger; you can explicitly add `--shortcuty` to have a compatible signing service process the empty-configuration template the build script generates. Pairing, personal configurations and phone uploads never go through that service.

After syncing you can ask in Telegram "What's on tomorrow?" or "How much have I slept these past few days?". Every summary carries the time it was collected. The server keeps the latest summary, and wakes the assistant of users who turned on proactive notifications only when something changed. You can also ask the assistant in chat to report the latest synced summary at a set time every day, for example the phone syncs at 07:45 and the assistant sends a morning briefing at 08:00. When the phone was offline, the lock screen blocked reading health data, or an automation missed a run, unlocking the phone and running it manually refreshes the data.

The calendar covers events for 14 days starting today; calendar events and incomplete reminders are capped at 200 each. Health is summarized on the phone for the last 7 days. The shortcut adds up recognizable actual sleep intervals per local calendar day, merging overlapping periods; when there are no readable samples, the value is left missing. The server receives only daily values, and the model sees the matching summary only when it queries it. Users can unpair in chat, and the old configuration stops working immediately. Pairing again lets you change what's shared or the proactive notification option.


## Security: what to know

The agent's computer can reach only the public internet, and only over http and https (ports 80 and 443): its network has no way out, and everything goes through a proxy (`egress`), which won't let it connect to this machine, your LAN, Tailscale addresses or other people's computers. See which hosts it has visited with `docker compose logs egress`. To open other ports, put `EGRESS_PORTS=80,443,8080` in `.env`.

It can still send what it knows anywhere on the public internet; that isn't blocked. Your model key and Telegram token are not in that container. Details, test results and the holes not yet closed are in DESIGN.md §6.

## Development

```bash
pnpm test    # needs no database, Docker or API key
pnpm check   # format, lint, types
```

## License

[MIT](LICENSE).
