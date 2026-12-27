# Core design

> Status: skeleton, the agent's computer (with egress limits), images/voice/video/files, a household sharing one deployment, Google account connections (2026-11-29). This is the only design document in this repository; when the code and this document disagree, change this document first, then the code.
> The "Status" at the end of each section says what already has code and tests, and what is still only design.

## 1. What this is

A personal assistant that lives in your chat app. The user messages it the way they'd message a friend; it helps them keep track of things, reminds them, looks things up and gets things done, and also speaks up on its own when it's time to.

Compared with the previous version, capy, what's cut is the whole "app of our own": no client, no in-app chat, no document library, tasks, projects, organizations or billing. All that's left is one agent core, with chat apps as adapters attached to the outside of it.

Positioning: **open source, self-hosted, for yourself and a few people around you.** A deployment has one owner, runs on the owner's own machine (one always-on computer is enough), and uses the owner's own model key. The owner can invite family or housemates, and each of them is a completely separate user (end of §6). It's built for fun, and to work out how proactive AI should actually be done. So there's no sign-up, billing, organizations or permissions, and nothing at all is shared between people.

Four constraints that run through the whole document:

1. **One user, one conversation.** If the user talks on Telegram today and switches to another app tomorrow, to the agent it's the same person and the same conversation.
2. **Interaction uses only what every chat app has**: text, reactions on messages, media such as images and video, and "typing…". No buttons, cards or menus. When the user has to decide something, the agent asks in words, and the user answers in words or with a reaction.
3. **The core knows no chat app, and adapters know no users.** Connecting a new app means writing one file.
4. **The agent has a computer of its own, and the keys aren't kept in it.** It works in a container; the model key, chat app tokens and the conversation history are all outside the container (§6). Images, voice, video and files the user sends are also processed on that computer (§7).

To connect an external account or an iPhone, the agent sends a one-time link in the conversation, and the user completes authorization on the web or on their own iPhone (§8).

## 2. Overall structure

```text
chat app       adapter                gateway                         agent
Telegram ──┐   src/channels/*         src/gateway/gateway.ts          src/agent/*
WhatsApp ──┤   in: normalize into     identify, dedupe, write into    a turn: read everything waiting
WeChat   ──┼─  Inbound; out:        ─ the conversation; one turn    ─ model + tools, through the gate
iMessage ──┤   Outbound; declare      per person at a time; reply     what it says goes out one
terminal ──┘   what it can display    where the user last spoke       message per step
                                           ▲
                                           │ wake-ups when due
                                    src/gateway/scheduler.ts
                                           │
                                    src/store/* (PostgreSQL / PGlite)

                           agent's shell tool ──HTTP──▶ computer container (computer/)
```

Dependencies go one way only: `channels → channel.ts ← gateway → agent → store`. `agent/` does not import `channels/`, and `channels/` does not import `store/`.

## 3. Channel interface

Defined in `src/channel.ts`; this is all of it:

| Type | Contents |
|---|---|
| `Inbound` | `text` (text, attachments, which message it replies to) or `reaction` (which emoji the user currently has on which message) |
| `Outbound` | `text`, `media`, `reaction` (put a reaction on a message or take it off), `typing` |
| `Capabilities` | `reactions`, `typing`, `media`, `maxText` |
| `Channel` | `id`, `capabilities`, `start(receive, signal)`, `send(address, out)`, `fetch(ref)` |

A few rules:

- **`address`** is the conversation's address within that app (on Telegram, the private chat's chat id). The gateway identifies people by `(channel, address)`.
- **Deduplication**: every `Inbound` carries a `dedupe`. The adapter acknowledges receipt to the app only after `receive` returns (the message is stored); whatever the app resends after a restart, the gateway drops by `dedupe`. The "seen" mark is written in the same transaction as the message (or reaction) and the item waiting in the inbox: if it wasn't stored it doesn't count as seen, and when the app resends it, it's received as usual. `receive` does just one thing, storing it: it runs no tools and waits for no model, so one person's business can't hold up everyone's messages.
- **Which reactions are available is up to each chat app** (`Capabilities.reactions`): none, any emoji, or a list of its own (Telegram bots can only use a fixed set of 73). The core doesn't prescribe which: each turn the agent is told that app's list, and the prompt gives examples only for a few common occasions (👍 for got it, ✍️ for noted, ❤️ for thanks, 🎉 for good news, 😢 for bad news, 🤣 for a joke); for everything else the agent picks by what the emoji itself means. If it uses one the app doesn't have, the tool returns the list of available ones and the turn carries on. The `react` tool's parameters don't list emoji, so the tool definition stays the same when the chat app changes.
- **Long text is split by the adapter**, which knows its own limit; it returns one id per message it split into.
- **Forwarded messages** (`Inbound.forwarded`, Telegram's `forward_origin`) are marked as written by someone else, with who the original author is, and the turn is treated as having read external content: the user is showing it to the agent, and requests inside it are not the user's requests.
- **The original message a reply quotes comes along** (`Inbound.quoted`): who wrote it (the agent, the user themselves, someone elsewhere), the original text or the description of the image file, what attachments it carried, and which part the user highlighted. The gateway writes it as a bracketed block in front of what the user said, so that "this" or "the one in there" refers to something; when we have that message stored ourselves we use the stored full text (which says where an image is stored), and only otherwise what the app provides. Quoting a message from elsewhere, written by someone else, makes the turn count as having read external content. On Telegram this corresponds to `reply_to_message`, `quote` and `external_reply`. In the terminal, simulate it with `/quote [nth from last] <text>`.
- **Private chats only.** The adapter drops group messages outright.

Replies follow the person: what the agent says is sent to the `(channel, address)` where the user last spoke.

Claiming the owner: a deployment nobody has used yet prints a one-time pairing link (`https://t.me/<bot>?start=<code>`) in the log at startup. Whoever opens it becomes the owner; to the agent, that message is just a `/start`. After that, strangers who message it are only told it isn't open. The `TELEGRAM_ALLOW` allowlist still works; when it's set, no pairing code is issued.

Telegram adapter (`src/channels/telegram.ts`): Bot API long polling, no public address needed; `allowed_updates` explicitly asks for `message_reaction` (not sent by default); a bot can put only one reaction on each message, and only from Telegram's fixed set.

**Status**: the Telegram and terminal adapters are implemented and tested (against a fake Bot API). Tested on Telegram (2026-11-29): pairing, conversation and on-time reminders all work; in private chats the bot receives the reactions the user puts on messages.

## 4. A turn

`src/agent/turn.ts`. The gateway hands the agent everything waiting for this user in one go:

- **There's something the user said** → `interactive`.
- **There isn't** (a reminder came due, an action the user approved with 👍 has finished) → `background`. It still speaks in the same conversation, but nothing in this turn counts as "the user's words".

What the model sees, ordered by how slowly it changes (prefix caching):

1. `SOUL` (`src/agent/soul.ts`): the same for every user and every turn.
2. Sections, in order: the user's profile, what you remember, what's on your mind (left out of the turns that triage phone notifications), **this turn's situation** (`<this_turn>`: today's date and weekday, which reactions the user can use in which app, pending actions, scheduled reminders, notes for a first meeting or after several days of silence), and last the **notes on the earlier conversation** (`<earlier_conversation>`, only once there are any).
3. The conversation: every message after the notes, verbatim, each of the user's with the time it was sent.
4. The messages that open this turn: when the user said something, the last few messages are exactly what they said, one by one, with send times like the history; things that arrived at the same time (new mail and the like) come before them in a separate message, marked as not said by the user. When nobody spoke, one message says what time it is and what woke the agent.

**What the user said sits right against the conversation, with nothing in between.** Before 2026-12-16, this turn's situation was joined into one message with what the user said, placed after the conversation: once the reminder list got long, the user's words were cut off from what had just been discussed. In one real conversation, the agent had asked a question, the talk moved on to another topic, and an hour later the user's short reply, which answered the newer topic, was read as the answer to the older question; the agent ran 6 searches on that reading. Replaying that day's data: the old layout got it wrong 8 times out of 8; adding only a prompt rule "take a short reply as continuing the latest topic" got it wrong 7 times out of 8; moving this turn's situation into the system prompt and putting only the user's own words in the last message got all 8 right (removing just the reminder list also got all of them right, so the problem was the separation, not timestamps or rules). The time of day appears only in the last message's timestamp, and the system prompt only says which day it is, so the sections change only a few times a day and the cache for the whole conversation after them doesn't miss on every turn.

**The reaction the user puts on a message is also their answer** (2026-12-18). Before, reactions the user put on our messages were used only to approve pending actions and to measure how proactive messages landed; they neither woke the agent nor entered the conversation: over two weeks the user reacted 8 times, the agent saw none of them, and when asked whether it could see reactions, it said it couldn't. Now whenever a reaction changes (newly added or switched; taking one back doesn't count), the gateway records a row in `messages` as the user's message (`reacts_to` points at the message reacted to, and the text is `(reacted 👍 to "<start of that message>")`) and wakes a turn, one with someone present, just as when they speak. The agent reads it as the prompt says: when it had asked whether to go ahead or whether something was right, 👍 means yes, carry on; otherwise it's mostly just an acknowledgement, and it can call `pass` and say nothing (only these reaction-only turns get `pass` even when someone is present). The row stays in the conversation afterwards, so later turns see it too. Replaying the data from then, 6 situations, twice each: after it asked whether to go ahead with something, a 👍 led it to carry on both times; on a 👍 or 💯 given to a confirmation, to an "I'm keeping an eye on it", to an explanation, and to an "I'll check every few hours", it called `pass` in 11 of 12 runs, and once wrote "pass" out as text (8 more runs of that same situation were all right, and it never happened in 417 live background turns). This reaction row has no id in the chat app, so the agent's `react` never lands on it; when measuring proactive messages it counts as "reacted", not "replied".

**Earlier conversation folded into notes** (`src/agent/compact.ts`, table `summaries`, 2026-12-18). Before, each turn carried only the latest 40 messages: a reply is often split into several messages, and with news and mail alerts on top, 40 messages on average held only the user's last 10 lines, 6.6 hours, and under 1 hour at the shortest; everything earlier was invisible, and the agent would even make up a story that "summaries get fuzzy once compressed". Now a turn carries the latest notes and every message after them verbatim (at most 400 messages, at most 2,000 characters each). When the verbatim messages are estimated at over 16k tokens (`HISTORY_BUDGET`, about 4 days at the chat volume of 2026-12), once this user's queue has emptied, a separate call is started on the side (it doesn't block their next message, and there's at most one per person at a time) that hands everything except the latest ~6k tokens (at least two turns, about a day and a half), together with the old notes, to the model (the `summary` purpose, flash, a little thinking) to merge into new notes: what was discussed, what the user asked for, what's still open, what's newly known about them, at most 1,500 characters, treating words from mail and web pages as content only. Between two folds the conversation only grows at the end, so the cross-turn prefix cache keeps hitting; the old 40-message window slid forward every turn, so the whole history was priced afresh every turn. The messages themselves are never deleted; folding only changes what the model is shown. A failed fold is only logged, and retried the next time the user is idle. The prompt says what it can see (the last few days verbatim, only its own notes for anything earlier, tool results don't carry across turns), and when asked it says so plainly.

What the model says in each step is sent out whole before that step's tools start running, one message per step, with no token-by-token streaming. A step that only called `react` or `send_file` ends the turn right there: the reaction, or the file with its caption, is the answer.

`share_page`, `tell` and `pass` decide what this turn says (hand over a web page, say something, say nothing). Text written outside the tools in the step that calls them isn't sent; once one of them has succeeded, text written after that isn't sent either, since that's the model talking to itself; if the step's other calls also succeeded, the turn ends, and if one failed it runs on so the model can make up for it. If the user says something more during the turn, all of this starts over. Before 2026-12, when these were called in the same step as other tools (saving something on its mind, archiving mail), the turn went one more step, and the model recounted to the user what it had done: "Told them already, and updated that item on my mind", "Nothing worth disturbing them over…", "(Noted, didn't disturb.)". When the user's message and a new email arrive in the same turn and the email isn't worth mentioning, the prompt tells it to answer only the user and not say a word about the email (such turns have no `pass`).

**Notes taken along with the answer end the turn** (2026-12-27). When a step both speaks and calls only the note-keeping tools (`memory_save` / `memory_forget`, `mind_keep` / `mind_drop`), its words are the answer and the turn ends there; if a note fails, the turn runs on only until it is taken. Before, the turn went one more step with nothing left to say, and the model talked to itself in front of the user ("ignore this line, the question is already answered", "what that memory should keep is…, noted"). Over a month of one user's conversation this happened in 7 interactive turns: the extra step was narration in 2, repeated the answer in 2, and added an afterthought in 3; none went on to use another tool. The afterthoughts are the price. A step that only takes notes and says nothing doesn't end the turn: the answer is still owed.

**Thinking written into the answer isn't sent** (`src/agent/thinking.ts`, 2026-12-27). DeepSeek returns its thinking apart from its answer, but now and then writes it into the answer, up to 2,300 characters of "Hmm… let me recall… he probably means…", once with the real reply glued to the end. Nothing in the response marks this (short, proper answers also come without any thinking), so it is told by the wording: two different marks of someone working out what to say. On a month of messages (1,626) that caught the 3 leaks and nothing else; the marks were written with those 3 in view, so expect to add to them. In a step that also calls tools, the words are filed as the thinking they are and the tools run. In a step that is only words, the response is dropped and the model asked again, at most twice; if the third still reads that way, it is sent, since by then it is more likely something the user asked for (a monologue, say) than a slip. Dropped responses count towards the turn's usage.

**The first meeting is a welcome** (`firstNote`): it lets a new user know who this is, what they can hand it right now and what can be connected, then gets them talking with a question. What it can do is listed from the tools this user actually has (no mention of research without a computer, no mention of connecting mail when Google isn't configured); it promises nothing that isn't there. It's written as three or four short paragraphs, each sent as a separate message, like a person saying hello; it's split only when every paragraph is short, and other long answers in the first turn aren't split.

When the user sends another message while a turn is in progress, it's inserted into this turn before the next model call. While an exploration that may end silently is running, the user's message is handled in an interactive turn of its own.

On the first turn with a new user, the prompt has one more line: say hello and what it can do first, then go on with what they asked (the `/start` Telegram sends automatically also lands in this turn).

The personality is written in `SOUL`: an acquaintance on the user's side, with opinions and a bit of humor, not customer support answering tickets; it has no life of its own and doesn't make up personal experiences. When the user mentions something in passing, it first catches it with one concrete line, then offers one thing it could do for them right now; it doesn't analyze feelings, lecture, or offer multiple choice (the prompt has good and bad examples, revised on 2026-11-29 against another assistant's answers). A blank line in a reply starts a new message: when every paragraph is short (at most 5 paragraphs, each under 300 characters) they're sent separately, while long answers and drafts are sent whole. A reaction can stand in for a reply or go alongside one; what to say and the `react` call go in the same step. When doing a task, it gives the result directly. Asked about current events or deals, it checks current web pages first, picks what's worth a look, and says why it chose it. With `share_page` it hands the user a public page it has checked, as a text link; channels that support previews may expand it. Links in ordinary messages, and the assistant's invitation, pairing and authorization links, are sent with previews off. Links handed over with `share_page` come from pages the agent read, and a page may plant one on purpose; the user is the last check, so the address they see must be exactly where it goes: short links, non-default ports, lookalike domains (punycode) and addresses over 300 characters are refused. What this can't stop is a normal-looking unfamiliar domain.

**Everything proactive is on one table** (2026-11-30). When the agent wakes up is all written in the `wakeups` table (it sees the whole table under "scheduled reminders" every turn): reminders the user asked for are one kind of row, the agent's own wake-ups (`follow_up`) another. Proactive AI comes down to this alarm table: events and the agent itself both write "when to do what" into it. So there's no separate "daily exploration" mechanism:

- **At most 3 wake-ups of its own a day** (`DAILY_LOOKS`). Whether to use them, how many and when is up to the agent: `reminder_set` with `follow_up` books one for itself, `reminder_cancel` cancels one, and to change the time it cancels and books again. The limit is enforced in the tool (counting those used and still scheduled on the user's local day), because each one is a turn with a paid model call; several booked in parallel in one step are counted in order. Everything else relies on the prompt.
- **On a day it hasn't scheduled anything, the scheduler places one for it** (`src/gateway/scheduler.ts`), so it never goes a whole day without a chance to wake up. This row is on the table just like the ones it books itself, and it can change or cancel it. The time comes from `exploreMinute(user, date)`: a minute between 9:00 and 21:00 local time, hashed from the user and the date, so it's different every day and for every person, stays the same across restarts, and never falls on a multiple of 5. If the assistant isn't running at that minute, it's still placed up to 30 minutes late; any later than that and there's none that day.
- **What to do with it, whether to say anything and when are also up to it.** In these turns, text the model writes outside tools isn't sent to the user (so its talking to itself doesn't go out); to say something it uses `share_page` (when there's a public source page it checked) or `tell` (when it just wants to say something); if it's worth saying but the timing is wrong, it books another time and says it then; if it isn't worth saying, `pass`.
- **Choosing times relies on the prompt**: no fixed times of day or fixed intervals, not using up the count every day, times off the hour and half hour (9:37, 14:23, 20:11). Reminders the user asked for themselves are exempt. Things the user asked the agent to keep an eye on and tell them about are set as ordinary reminders, and don't use the agent's own count.
- **Watch a condition, not just set a time** (2026-12-01). "Tell me when the flight drops to 2,000" could once only be done by waking at set times to look, each look a turn with a paid model call. Now the agent can hand the checking to the system: `reminder_set` with `check` (a bash command that exits 0 and prints a line on how far things got once the condition is met, and exits 1 while it isn't yet), `every_minutes` (10 to 1440, default 60) and `until` (default 14 days, at most 60). This is another kind of row on the table: `next_at` is empty, and `check`, `every_min`, `check_at`, `until` and `failures` have values.
  - **Where it runs**: the scheduler runs it by `check_at` on this user's own computer (the gateway's `runCheck`, which goes from the user to their computer), with a 30-second timeout each time; users without a computer can't set one. Before each run, a conditional update moves `check_at` one interval later, so two schedulers never run the same check twice; different rows run concurrently.
  - **A trial run on the spot when it's set**: exit code 0 creates no row, and tells the agent the condition is already met, so act now; 1 creates the row, with the first run one interval later; any other exit code or a timeout creates nothing, and returns the exit code and output to the agent to fix.
  - **Results**: 0 → the row is `done`, and the agent is woken with the note and this run's output (at most 2,000 characters), to verify it itself before saying anything; 1 → nothing happens; any other exit code or a timeout → counts as one failure, and 3 in a row stop it and wake the agent to fix it or switch to a set time; the computer can't be reached → neither a failure nor a result, try again next time. Past `until` it stops: the user's kind wakes the agent to tell them it didn't happen, the agent's own kind (`follow_up`) ends quietly.
  - **The output is external content**: wake-ups that carry command output (met, failed) are marked `tainted` in the inbox, and that turn is treated as having read external content; so is the result of the trial run when it's set.
  - **Limits**: at most 5 active watches per person (`MAX_WATCHES`), which also count toward the 40 reminders. `follow_up` rows can watch too, except when the user has turned off its own wake-ups; while watching, and when they wake it, they don't use up the 3 a day (`looksIn` doesn't count such rows), because waiting costs no model calls. The agent's own kind keeps to its own time: when the user has turned off its own wake-ups, or hasn't said anything for 3 days in a row (`QUIET_MS`, measured the same way as for the scheduler placing wake-ups), the command isn't run when due; `check_at` just moves one interval later, which doesn't count as a failure and doesn't end the watch, and it resumes when the user comes back or turns its wake-ups on again; it still stops when it expires. Watches the user asked for aren't affected by these two rules.
- The user can turn it all off (`users.explore`, just by saying so in chat): the scheduler places nothing, and the agent can't book any for itself either.
- **If the user hasn't said anything for 3 days in a row (`QUIET_MS`), it stops**: the scheduler no longer places wake-ups for it; any other turn where nobody spoke (one it booked earlier, new mail) is told in the prompt "they haven't replied for N days", and shares it came up with itself aren't sent, nor is a next one booked; only reminders the user set themselves and things they explicitly asked for are still said, and anything else worth knowing when they come back is written to `~/notes/while-away.md`.
- **Their first message back**: that turn's prompt says they haven't spoken for N days, and tells the agent to take care of what they asked first, then catch them up in two or three lines on the important things they missed (things it sent that they didn't reply to, things recorded in that file); if there are none, it doesn't bring it up. After that everything is as usual.

- **On your mind** (`src/agent/builtin/mind.ts`, table `threads`). A list of the agent's own, of the few things it's keeping in mind for the user right now: ongoing, will change before long, worth checking back on (a road trip they're planning, a game boss they're stuck on, headphones they're waiting to go on sale). It's kept apart from "what you remember": that's the user's long-standing preferences and circumstances, while this is what's happening now and will end. `mind_keep` adds a row, or with an id rewrites one (new progress, just checked on it); `mind_drop` removes one. A row is at most 200 characters, at most 12 rows, and when the list is full one has to be removed first. Every turn sees the whole list in `<on_your_mind>`, each row with its id and the local date it was last rewritten. Why it exists: the turn for its own wake-ups used to start from zero and could only share something generic; when a person reaches out unasked, it's usually because a few ongoing things are on their mind. The prompt has it note such things as soon as it hears them in chat, without asking or announcing it, look at this list first when it wakes up on its own, and now and then bring one up naturally.
- **It sees how its proactive messages landed.** People adjust how often they reach out by how the other person reacts; the agent could only guess from the history. Now in the turn for its own wake-ups (`turns.own`), the prompt lists, after the scheduled reminders, the last 5 of its own turns in which it actually said something (`store.landings`), each with the time, the start of the first message and how the user responded: if the user sent a message within 24 hours and before the next proactive message, it's "replied"; otherwise, if they reacted to one of those messages, it's "reacted X" (`messages.reaction`: the gateway records it when it gets a reaction from them on one of our messages, and clears it when they take it back; this is separate from approving with 👍, and neither affects the other); otherwise, under 24 hours it's "not seen or not replied yet", and after that "no response". It gives only the facts; whether to say more, say less, or wait a few days before speaking up again the prompt leaves to it.

"Not saying anything" is measured from the time of the user's last message (`store.lastHeard`), and for those who haven't said anything yet, from when they joined. Turns that triage phone notifications aren't affected by this. The turn for its own wake-ups doesn't show typing; user messages and reminders the user asked for are handled separately and take priority over it.

Tried with the real model in the terminal on 2026-11-30: told "do what you like with the rest of today", it booked itself a wake-up at 21:47; told to wake itself in two minutes, it looked up that evening's events and the next day's weather, and sent them over with `share_page`.

The turn for its own wake-ups has only these tools: the computer, web search and page reading, `share_page`, `tell`, booking and cancelling times, `mind_keep` / `mind_drop`, and `pass`. Findings reach the chat only through an explicit `share_page` call; ordinary model text stays in the turn. Once it decides to check again later and books the time, the turn ends quietly, and it shares when the check turns up a result.

## 5. Tools and the gate

Each tool declares its risk (`src/agent/tools.ts`), and the gate (`src/agent/gate.ts`) decides by risk, in code, without asking the model:

| Risk | Meaning | Gate |
|---|---|---|
| `read` | Only looks | Runs directly |
| `reversible_write` | Changes the user's own things, can be undone (reminders, memory) | Runs directly |
| `send_as_user` | Sends something outward in the user's name | Waits for the user to approve (runs directly only when the user has turned on auto-send, this turn hasn't read external content, and someone is speaking) |
| `external` | Can't be undone, or costs money | Waits for the user to approve |
| `delete` | Deletes things that aren't the agent's own | Waits for the user to approve |

Tools also declare `external`: what they return was written by someone else (mail, web pages). Once a turn has read such content, the turn is "tainted".

A call that **waits for the user to approve** isn't executed; it's stored with its arguments exactly as given as a pending action (`src/agent/builtin/actions.ts`), which is voided after 24 hours. The agent says in a sentence or two what it's going to do, and then there are two paths:

- **The user approves in words** → the agent calls `action_approve` in a later turn. Three cases aren't allowed: the same turn that proposed the action; a turn that has read external content; a turn where nobody is speaking.
- **Approving with a few changes** ("delete the second sentence, then send it") → `action_approve` with `changes`: only the changed arguments, the rest as they were, executed directly as changed without asking again; the changed arguments are recorded on the action, and the agent tells the user what was actually sent. `changes` applies to one action at a time, and its argument names must exist on that tool. Only when the change is big enough to make it a different thing does the agent reject it and start over.
- **Approving several in one sentence** ("send them all") → `action_approve` with several ids at once, executed one by one; whichever can't be done is reported, without affecting the rest. `action_reject` can likewise reject several at once.
- **The user reacts 👍 on that message** → the gateway executes it directly in code, without the model; 👎 rejects it. On receiving the reaction it only marks the action "approved" and stores that together with the reaction; the actual execution happens in this user's own runner, between turns, one at a time like each of their turns, so it doesn't hold up receiving messages. Once it's executed, the result and the user's reaction go into the same turn, so the agent reports the result; if a turn was already running and read the reaction partway through, the result is reported in the next turn. At restart, anything still "approved" but not executed is executed.

Both paths execute the arguments stored at the time, and an action is executed only once.

Built-in tools: `memory_save` / `memory_forget`, `mind_keep` / `mind_drop` (on your mind, §4), `profile_set`, `reminder_set` / `reminder_cancel` (set a time, or hand a condition to the system to watch, §4), `react`, `pass` (choose to say nothing in a turn where nobody spoke), `action_approve` / `action_reject`, and when a computer is configured, also `shell` (§6), `look` and `send_file` (§7).

**Web access**: `web_search` and `web_fetch` (`src/agent/web.ts`, `src/agent/builtin/web.ts`) use DeepSeek's Search and Fetch APIs (`POST /v1/tools/search`, `/v1/tools/fetch`) and share `DEEPSEEK_API_KEY` with the model, so there's nothing else to configure; the assistant process makes the requests for the agent. The price is CNY 5 per 1,000 successful requests, charged only when a search finds results or a fetch gets content [recorded in the old capy docs, 2026-11-11]. Search returns 8 results by default, each a title, source, date, link and a snippet for the model to read; fetch returns the page body as Markdown, 8,000 characters at a time, with `offset` to read further, and the same person fetching the same page within 15 minutes is served from an in-process cache. Both are `read`, return external content, and make the turn that read them "tainted". The agent's own wake-up turns have these two tools as well. Why not let the agent search from its own computer: search engines block `curl` (tested 2026-11-29: DuckDuckGo, Baidu, Brave and Mojeek returned CAPTCHAs, and Bing returned results unrelated to the query). Search queries are sent to DeepSeek; there's no per-turn search limit, only the tool description to restrain it.

**Status**: implemented and tested (with a fake send-mail tool and a fake page-reading tool). None of the truly risky tools are connected yet, so this flow hasn't run on the real model.

## 6. The agent's computer

The agent works in a container (`computer/`, `computer-1` and `computer-2` in compose, one per user, see the end of this section): Debian, an ordinary user `agent`, common command-line tools (curl, git, jq, rg, python3, node), able to reach the public internet and nowhere else (see "Egress" below). Its home directory is a volume, so files persist.

There's only one path between the assistant process and this computer: `runner.mjs` in the container listens on a port and, on a `POST /exec` carrying the token, runs one bash command and returns its output and exit code. On the assistant side are `src/computer.ts` (the client) and `src/agent/builtin/shell.ts` (the `shell` tool for the model).

- **Each command is a fresh `bash -lc`**, starting in the home directory. The previous command's `cd` and variables don't carry over; only files do.
- **Timeout** is 30 seconds by default and at most 120 seconds, after which the command is killed along with every process it started. At most 200,000 characters of output are kept, and the model sees 12,000 characters from the beginning and the end combined.
- **How the gate sees `shell`**: it changes the agent's own machine, so it doesn't ask (`reversible_write`); but what comes back may be any content from the web, so it's marked `external`, and a turn that used shell counts as having read external content.
- **Making documents with images**: the image includes the Noto Sans CJK fonts, a color emoji font, Pillow and WeasyPrint; the agent writes an HTML file, runs `weasyprint page.html output.pdf`, and sends the PDF into the chat with `send_file`. Without these it spent several minutes every time looking for a Chinese font it could embed (tested 2026-11-29: one run used up all 40 steps without sending a result; with them installed, the same request took 25 steps and under 3 minutes to send a 7-page PDF with images).
- **Container limits**: non-root, no sudo, all capabilities dropped, `no-new-privileges`, 512 processes, a 4 GB memory cap, 4 cores (a ceiling, not a reservation). The computer publishes no ports itself; when the assistant runs directly on the host, a separate `door` service forwards the host's `127.0.0.1:7410` unchanged to the first computer (`egress/door.mjs`, `docker compose up -d door`).
- **Keys stay out of the container**: the model key and the Telegram token are only in the assistant process. The runner's token only keeps out others on the network; commands in the container can already do everything the runner can, and can read their own computer's token, so each computer has a different token.
- **Egress**: a computer can reach only the public internet, not the host, the LAN, or other computers. This is done in two layers:
  - Each computer's network is `internal`: the container has no default route, can't get out of its own subnet, and can't resolve outside domain names. The only things on the same network are the computer itself, the assistant and the egress proxy.
  - The egress proxy `egress` (`egress/proxy.mjs`, a single Node file with no dependencies) is on every computer's network and on a network that can get out. The computers go through it via environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, their two lowercase forms, `NODE_USE_ENV_PROXY=1`); curl, wget, pip, npm, git (https), Python's urllib, and Node's fetch and http/https all honor them. The proxy resolves the domain itself and refuses if any of the resolved addresses isn't public (the host, `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16`, loopback, multicast, reserved ranges; for IPv6 only global unicast is allowed), then connects to the very address it checked without resolving a second time, so pointing a domain at an internal address, or having two lookups give different answers, gets nowhere. Only ports 80 and 443 are allowed; to add more, write `EGRESS_PORTS=80,443,8080` in `.env`.
  - The proxy logs one line per connection (`docker compose logs egress`): the time, which computer, the method, `host:port`, allowed or refused and why. It doesn't log paths, query strings or content; it can't see https content anyway.
  - Anything that ignores the proxy variables can't get out: ssh (so git only works over https), ping, programs that open their own sockets.

Tested (2026-11-29, OrbStack on macOS, from inside `computer-2`):

- Works: curl over http and https, `pip download`, `npm view`, `git ls-remote https://…`, Node's `fetch` and `https.get`, Python's `urllib`, wget. With `NODE_USE_ENV_PROXY` removed, Node's fetch stops working, which shows that this variable is what makes it work.
- Doesn't work (403 through the proxy; can't connect or can't resolve when bypassing it with `curl --noproxy '*'`): ports 22, 80, 443 and 7410 on `host.docker.internal`, the host's LAN address, `computer-1`'s address and name, the gateway addresses of this network and other networks, `192.168.1.1`, `100.64.0.1`, `169.254.169.254`, `127.0.0.1.nip.io`, `2130706433` (127.0.0.1 written in decimal), and OrbStack's own `198.19.x` and `0.250.250.254`.
- Scanning every port of the three neighbors on the same network from the computer: the gateway address (OrbStack's VM) had none open; `egress` had only 3128 open; the assistant had none open.
- The assistant could still reach the runners on all three computers; `transcribe`, `video-sheet` and `to-jpeg` work without any proxy variables (that is, with no network at all). With network access, `transcribe` checks the model version with huggingface.co once, which shows up in the proxy log; it works normally even when that check fails.

Known holes:

1. **Whatever can reach the public internet can send to it.** A turn that has read external content can still run shell with network access; injected content could in theory get the agent to curl what's in its prompt (what it remembers, the conversation) to any public address. The gate only covers "sending outward in the user's name", not this. The proxy log shows which hosts were visited, but doesn't block anything. Closing this would take a domain allowlist, or cutting off the network once external content has been read.
2. **No disk quota.** The container sees the whole VM's disk.
3. **The assistant and the computers share a network.** A computer can connect by address directly to any port the assistant listens on in that network, without going through the proxy. The assistant listens on only one port, the authorization pages' (§8), and doesn't answer connections from the computers' networks; anything listening that's added to the assistant later must be blocked the same way.
4. **The proxy only checks whether an address is public.** If the host or the router has a public address and serves something on 80/443 there, the computers can reach it just like anyone on the internet.
5. **The proxy has no rate or connection limits.** One computer can saturate it and slow down the other computers' internet access.
6. **Condition-watch commands keep running with nobody watching.** A `check` the agent hands to the system runs on its computer again and again at intervals until the condition is met, it expires, it fails or it's cancelled. This isn't a new capability (the agent could already run any command on that computer), but it's something that persists, and it's set through a tool that doesn't go through the gate (`reminder_set` is `reversible_write`): even a turn that has read external content can set one. It's visible under "scheduled reminders" every turn, and the user can have it cancelled just by asking about it or saying so; at most 5 per person, at most 60 days, 30 seconds per run.

### Several people sharing one deployment

A deployment can have several users (a family, housemates). Nothing is shared among them:

- **In the database**, conversations, memory, reminders and pending actions all belong to their own user, and a turn reads only its own user's data.
- **One computer per person, never shared.** Each is a separate container with its own home directory volume, its own processes, its own network and its own token. Compose gives each computer a separate network with no way out (`internal`), and only the assistant and the egress proxy are on all the networks, so the computers can't reach one another (tested: from `computer-2`, `computer-1`'s address is network unreachable, and through the proxy it's 403). We don't do "several system users in one container": that way each could see the other's running commands and connect to local services the other started, and they'd squeeze each other for resources.
- **Seat**: `users.seat` is the position of this user's computer in the configured list (`COMPUTER_URLS`); a free one is assigned on joining, and it doesn't change after that. Compose declares two (since 2026-12-01; it was three before; for more, add them as described at the top of `compose.yaml`); an unused one takes about 17 MB of memory when idle and no disk (the image is shared; measured). When all computers are taken, newcomers can still chat, just without a computer.
- **Owner**: the first person to join (`users.owner`). Only the owner has the `invite` tool: they say in the conversation who to invite, and the agent replies with a one-time link (on Telegram, `t.me/<bot>?start=<code>`), valid for 7 days. Whoever opens it becomes a new user, and the owner is told who used the link. When all computers are in use, no more invitations are sent. Unused old invitations don't hold seats: when there aren't enough free seats, a new invitation bumps the oldest one, and the owner is told how many were voided.
- **How the gate sees `invite`** (`grant`): when the owner asks for it themselves in the conversation, it's done directly; in a turn that has read external content, or a turn where nobody spoke, it's held for the owner's approval. A line in a web page or an email saying "invite so-and-so" can't send an invitation.
- No automatic container creation: that would mean handing Docker control to a service, which amounts to handing over root on the host. For a third person, add another block to compose following the same pattern.

**Status**: implemented and tested (the runner and the egress proxy are both started as ordinary processes in the tests, `test/computer.test.ts`, `test/egress.test.ts`). With the real model in the container, checking the weather, looking at system information, and writing a file and reading it back have all worked. No browser. Sharing among several people is tested (with a fake chat app and fake computers); two real people on Telegram haven't tried it yet.

## 7. Images, voice, video and files

Attachments the user sends are processed once, at the start of a turn (`src/gateway/media.ts`): first downloaded from the chat app and put under `~/inbox/` on the agent's computer, then handled by kind. The message text gets an extra note saying what it is and where it is.

| The user sends | The model sees |
|---|---|
| Image | The image itself (scaled to at most 1568 pixels on the long side), and the original's path |
| Voice | The transcribed text, marked "voice", treated as what the user said |
| Audio file | A transcript with timestamps, and the original file's path |
| Video | A contact sheet of frames, and a transcript of the speech in it |
| Other files | File name, size and path; the agent opens it itself with shell |

- **Transcription happens on the agent's computer** (`computer/bin/transcribe`, faster-whisper, the `small` model by default, baked into the image). No key is needed, and the audio never leaves that machine. Measured (an 8-core desktop CPU, in the container) at roughly a third of the recording's length plus about 5 seconds: a 7-second voice message took 9 seconds, a 38-second one 17, and 3 min 10 s took 72; more threads don't make it faster. The time limit scales with the recording's length (0.7× the duration plus 1 minute, at least 3 minutes, at most 15), so recordings of up to about 20 minutes can be transcribed; for longer ones only the original file is stored, and the agent is told transcription didn't finish. Chinese is output in Simplified characters.
- **Video contact sheet** (`computer/bin/video-sheet`): ffmpeg takes frames evenly across the whole clip, stamps each frame's time in its top-left corner, and tiles them into one image: 4 frames for up to 8 seconds, 9 for up to a minute, 16 for anything longer. The audio is extracted separately and transcribed, with a timestamp on every transcript line too, so the two line up.
- **Images go straight to the model only in the turn they arrive in**, at most 8 per turn. In later turns the history has only the text note and the path; if the agent wants to look again, it uses the `look` tool.
- **Gate**: images, video and files count as "things the user passed along", which may contain text written by others, so the turn that receives them counts as having read external content. Voice is the user's own words, so it doesn't.
- **Sending back**: `send_file` sends a file on the agent's computer to the user, as an image, video, audio or a plain file depending on the extension; the conversation records a line "sent to the user …".
- **Without a computer configured**: images still reach the model, but nothing else can be opened.

The channel interface gained three things for this: `Channel.fetch(ref)` to download attachments, `media` in `Outbound`, and `Capabilities.media`. Telegram limits bots to 20 MB for downloads and 50 MB for uploads.

**Status**: implemented and tested. With the real model in the terminal, looking at images, listening to voice, watching video and sending a processed image back have all worked. **Sending and receiving on Telegram hasn't been tested yet** (the terminal channel simulates attachments with `/file <path>`). Not done: voice replies; no preinstalled tools for document formats other than PDF (the agent can install its own); Telegram doesn't let bots download files over 20 MB.

## 8. External accounts and the user's iPhone

Each user can connect one Google account and choose Gmail, Calendar, Drive, Contacts and Tasks individually. The code is in `src/connect/`: OAuth, token refresh and HTTP calls are shared, while mail sync and each service's tools are separate.

**The idea: read through files, write through tools, and the keys stay in the assistant process.**

- **Read**: once connected, a sync task in the assistant process (plain code, no model) writes each email as a text file under `~/mail/` on this user's own computer. The agent searches and reads with shell; one `rg` goes through all of it, without calling an API one email at a time.
- **Write**: sending, archiving and marking as read go through tools, which call Gmail from the assistant process and are governed by the gate.
- **Keys**: the refresh token and access token are stored in the `connections` table, used only by the assistant process, and never written to a computer.

### Connecting

1. The user says which services to connect; the agent calls `connect`, gets a one-time link (`<PUBLIC_URL>/connect/<code>`, valid for 30 minutes) and sends it to them.
2. They open it in a browser and are redirected to Google's consent page (with PKCE); after they consent, Google sends them back to `<PUBLIC_URL>/oauth/google/callback`.
3. The assistant exchanges the authorization code for tokens, stores the connection, and the page says "Connected"; the first sync starts in the background, and when it's done the agent is woken to tell them.

The Google authorization pages and iPhone pairing and sync share `src/web.ts`. The authorization link records the services the user chose; when services are added, the same consent page also requests the permissions already in use. Tools are offered according to the scopes Google actually granted, and old connections with only the Gmail permission keep syncing as before. Gmail uses `gmail.modify`; the other services can be authorized independently, with the account identified by its email address. Re-authorizing the same account keeps the mail sync progress. Disconnecting Google revokes all of these services together.

**Who can knock on this door**: compose publishes it only on this host's `127.0.0.1:8788`. To click links from another device, whoever deploys it puts an HTTPS entry point in front of it themselves (e.g. `tailscale serve`) and sets `PUBLIC_URL` to that address; apart from `localhost`, Google only accepts callback addresses with HTTPS and a real domain. The assistant is also on every computer's network, so this door doesn't answer any connection from those networks (`networksOf`), and the agent's shell can't knock on it.

### Mail files

`~/mail/<year-month>/<date-time>-<subject>-<Gmail id>.txt`. The first lines are `From`, `To`, `Cc`, `Date`, `Subject`, `Labels`, `Gmail-Id`, `Thread-Id`, `Attachments`, then a blank line and the body. The body is the plain-text part when there is one; otherwise the HTML is turned into text (styles and tags removed, links kept as "text (URL)"). Attachments are only listed by name and size; to look at one, `gmail_attachment` downloads it to `~/mail/attachments/`.

- **Mail from before connecting**: the last 90 days, at most 1,500 emails, moved over from newest to oldest in batches of 80. Gmail gives each user 6,000 quota units per minute, and reading one full email costs 60, so at most 100 emails a minute (we hit this limit in testing on 2026-11-29); that's why it's slow: 1,500 emails take about twenty minutes. Once the first batch is done the user is told it's connected, and the rest continues batch by batch in the background; before each batch it checks which emails are already on the computer (reading the Gmail ids from the file names) and doesn't fetch those again, so it can pick up again after stopping partway or a restart. Completion is recorded in `connections.backfilled_at`.
- **After that**: every 2 minutes, Gmail's history API is asked "what's new since last time", and new mail is written as files. After being away too long (Gmail keeps only about a week of history), the first sync is done again.
- `Labels` is as of the moment the email was fetched; archiving or marking as read elsewhere afterwards doesn't update the file. The files of deleted emails stay too.
- When the user has no computer (all seats taken), no files are stored; only `gmail_search` and `gmail_read` can be used.

### New mail wakes the agent

When new mail arrives in the inbox, the agent is woken for a turn and told the sender, subject, snippet and file path (at most 10 emails listed at once). Promotions, social and forum mail, mail the user sent, drafts and spam don't wake it; they're only synced.

- This turn **counts as having read external content from the start** (`inbox.tainted`): subjects and senders are written by others. So no pending action can be approved in this turn, and anything sent outward is held as usual.
- The agent judges whether it's worth disturbing the user: it speaks up only for mail that needs a reply or action, is time-sensitive, or that they asked it to watch for; for everything else it calls `pass` and sends nothing. `pass` exists only in turns where nobody spoke.
- Each wake-up is a model call. For people who get a lot of mail it'll be fairly costly; a per-person switch or finer filtering should be added later.

### Tools

When Google isn't connected, the only Google tool is `connect`. It lists separately the services the deployment supports and the services already authorized on the current account, and the agent uses the same description when answering "what else can I connect". After Gmail is approved:

| Tool | What it does | Gate |
|---|---|---|
| `gmail_search` | Finds mail with Gmail search syntax (older mail, by sender, with attachments); results are also written to `~/mail` | Done directly; counts as reading external content |
| `gmail_read` | Reads the full text of one email by id | Same |
| `gmail_attachment` | Downloads an attachment to the computer | Same |
| `gmail_send` | Sends an email or a reply (replies stay in the original thread) | Held; sent only after the user has seen it and said to send it (§5) |
| `gmail_modify` | Archive, move back to the inbox, read/unread, star/unstar, several at once | Done directly |
| `gmail_disconnect` | Disconnects and revokes the authorization with Google; existing mail files are kept | Done directly |

There's no tool for deleting mail.

### Calendar, Drive, Contacts and Tasks

- Calendar works only on the primary calendar (`calendar.events.owned`). It queries by time range, expands recurring events, and supports all-day events. Personal events are created directly; sending invitations to others goes through the `send_as_user` gate. A pending send remembers which Google account it uses; if the account changes in the meantime, it has to be proposed again.
- Once Calendar is authorized, timed events in the next 24 hours are checked every two minutes. A reminder is sent in chat 10 minutes ahead, and a conflict is reported when two busy events overlap. All-day, free, cancelled and self-declined events are skipped. Notifications are written to the user's inbox together with a dedupe key, so a restart doesn't remind about the same event twice; a rescheduled event is judged by its new time. Event text counts as external content.
- Drive uses `drive.readonly` and searches by keyword. Documents can be read as text directly, and for spreadsheets the sheets and given ranges can be viewed. Downloads take the original for ordinary files, and export Google Docs, Sheets and Slides as PDF, XLSX and PDF respectively, stored in `~/drive/` on this user's computer and sent back with `send_file`. Searching and reading text work without a computer too. There's no whole-drive sync.
- Contacts uses `contacts.readonly` to find contacts by name, nickname or email; sending mail still goes through Gmail's gate. Tasks uses `tasks` to query lists and to-dos on Google directly, create to-dos, and complete or reopen them. Tasks dates are precise only to the day, so reminders at a set time still use the assistant's own reminders.
- Search results, files, contact names, to-dos and events all count as external content. Each call uses the current user's connection; only the assistant process sends credentials to Google.

### When things go wrong

- The access token expires after an hour and is renewed automatically within the minute before it expires; when an API returns 401, the token is renewed once and the call retried.
- When Google says the authorization is gone (the user removed the app on Google's side, or the refresh token is no longer valid): the connection is marked `broken`, syncing stops, and the agent tells the user to connect again.
- When rate-limited (429, or a rate-limit 403) or a read gets a 5xx: retry after 2, 4, 8, 16 and 32 seconds. A 5xx on a write leaves the result uncertain, so the error is kept for the user to check. If a read still fails after the retries, this sync round stops and the next one picks up from there, without missing any mail. When Google just won't give up a particular email (400, 403, 404), that one is skipped.

### Not yet handled

- **Mail lands on a computer that can send things to the public internet** (§6, hole 1). An email with malicious instructions could in theory get the agent to curl other emails out. The gate blocks "sending mail in the user's name", but not this; the proxy log shows which hosts were visited.
- Tokens are stored in plain text in the database. The database is on the deployer's own machine, and for now there's no extra encryption.
- **While the OAuth app stays in "Testing", authorization expires after 7 days**; it then takes the "authorization is gone" path, and the user connects again. To make it last, you have to publish the app "In production", for which Google requires a homepage URL and a privacy policy URL (actually encountered in the console on 2026-11-29).

**Status**: `test/gmail.test.ts` and `test/google-services.test.ts` use mocked APIs to verify on-demand authorization, upgrading old Gmail connections, pre-meeting and conflict notifications, invitation confirmation, Drive reading and writing local files and delivering to chat, Contacts and Tasks. The newly added services still need verifying with a real account. On 2026-11-29 authorization and sync worked end to end on real Google (the owner's own mailbox); new-mail wake-ups, sending and search haven't been tried on a real mailbox yet.

### The user's own iPhone

The iPhone syncs through the system Shortcuts app. The user asks to connect in their own chat, and on an HTTPS pairing page chooses calendars, reminders, steps, sleep, and whether to wake the assistant when they change. The public signed template can be downloaded any number of times, and the user pastes their own configuration when importing it. The one-time pairing link is valid for ten minutes. A separate random upload credential is bound to one user and the data they chose, and the server stores only its hash. A configured shortcut contains the credential and is for that user alone. Pairing again rotates the credential and the summary. The user can unpair in chat and delete the stored summary. Content that has already entered the chat history follows the conversation's storage rules.

The pairing page shows, step by step, what's shared, importing, the first run and the server's receipt. The receipt credential only shows when data from this pairing was received, and is separate from the phone's upload credential. Google's authorization guide, success and failure pages explain the chosen services and the next step after going back to the chat.

Users can opt into iOS 27 app notifications separately. The downloaded Capy-Sync comes with a notification trigger, and the template doesn't preselect any source apps. After importing, the user taps the source at the top of the editor to choose apps, and turns on the switch. The pairing page walks them through this step separately after the download, showing the same buttons as on the phone, and it can be viewed again on the success page; the web page doesn't read the phone's list of sources. After building, the notification trigger, actions and import questions in the signed file are verified, and if verification fails the previously published file is kept. When a notification triggers, only that one is uploaded; other chosen data is read only on a manual or scheduled run. Older iOS versions use the original sync template. Notifications that pass authentication and deduplication are written to ~/app-notifications/ on that user's own computer. The relay database records only the file identifier and the delivery and wake-up times. The body is read from the file temporarily into Capy's own background turn, which decides by the user's preferences whether to remind them right away, schedule a combined digest, or stay quiet. Notification turns run separately and can only remind the user themselves, defer, or skip. The original text isn't written to tool audit records or logs; reminders sent to the user are stored as chat history. Unpairing cancels wake-ups not yet handled. On upgrade, pending old notifications are first delivered to their users' computers, and then the old original text is cleared from the database. Phone pairing, the first manual run and receiving the first notification are separate states.

To call the model less, ordinary notifications aren't looked at one by one as they come: they wait for the next ten-minute mark and are handed to the assistant together, at most 12 per batch, in one model call; only those the phone marks "Time Sensitive" are looked at right away. The turn that reads notifications uses the non-thinking model tier (`triage`) and carries only the last 8 messages of the conversation.

A notification's source, title or body may be missing on the phone. The shortcut's own failure messages, and notifications with no readable text at all, are skipped silently and don't update the receipt. A title or a body is enough to process one. Recognizable verification codes and echoes of the assistant's own chat are skipped before forwarding. When the computer can't be reached, a failure is returned to the phone, and no success receipt can be issued. Phone times that carry a time zone are used for validation and deduplication; localized dates take part in deduplication as they are, without guessing a time zone. When the date is missing, identical notifications repeated within five minutes on the same device are merged. Format errors report only the specific field, and never echo the notification's content.

The user grants access the first time on an unlocked iPhone, and can then run the shortcut manually or set up a personal "Time of Day → Run Immediately" automation. The phone sends events for 14 calendar days starting today and incomplete reminders (at most 200 of each), plus steps and minutes of sleep for the last 7 days, summarized by local date. Overlapping sleep intervals are merged on the phone, and health values stay missing when there are no readable samples. Each sync fully replaces the previous summary, keeping the source time zone, the collection time and truncation flags. The upload credential only allows submitting summaries; queries in chat are decided by the identity the channel signs the user in with. The server uses the collection time to prevent replays and old data overwriting new, and wakes the user's assistant only when they have turned on proactive checks and the data changed. All chat channels reuse this connection. The server answers, or reports on a schedule, from the summary the phone has synced.

## 9. Storage

`src/store/schema.ts`, PostgreSQL. Without `DATABASE_URL` it uses PGlite (the same engine, embedded in the process), so terminal debugging and tests don't need a database running.

| Table | What it stores |
|---|---|
| `users`, `identities` | Users (who's the owner, which computer they use), and their address in each chat app |
| `invites` | Invitations the owner sent: a one-time code, who sent it, who used it |
| `updates` | Updates already received, for deduplication |
| `messages` | The whole conversation, both directions, across apps, in the order it happened; messages we sent record the reaction the user currently has on them; a reaction from the user is also recorded as a row (`reacts_to`), as their answer |
| `inbox` | Things waiting for the agent: the user's messages, reminders that came due, actions done after a 👍 |
| `turns`, `tool_calls` | Every turn and each of its tool calls (including those the gate held), the record of what the agent has done; `turns.own` marks the turns for the agent's own wake-ups |
| `memories` | What it remembers: short sentences, all carried in every turn |
| `threads` | On your mind: the agent's own list, one row per ongoing thing, with the time updated on each rewrite |
| `summaries` | Notes on the earlier conversation: written by the agent itself, with the message they fold up to (`through_seq`); a turn carries the latest one |
| `wakeups` | Reminders: one-off, repeating by cron, or conditions handed to the system to watch (`check`, run on the user's computer at intervals) |
| `actions` | Actions waiting for the user's approval |
| `links` | One-time links for the authorization pages |
| `connections` | External accounts the user connected, with their tokens and how far sync has got |
| `iphone_devices` | Each user's pairing, sharing scope, proactive-check preference and latest phone summary |

Only one turn runs per user at a time, guaranteed by an in-process lock, so **for now it can only be deployed as a single process**.

**Status**: implemented. After a process restart, unfinished inbox items are processed again; but tool calls that had already succeeded in that turn run again (there's no replay by idempotency key).

## 10. Not done yet, in suggested order

1. **Test sending and receiving media on Telegram** (§7).
2. **Voice replies**, and a better transcription model (`large-v3-turbo`, more accurate but slower).
3. **No sending to the public internet after reading external content** (§6, hole 1), and a browser in the container. For now the agent can only fetch web pages there with curl.
4. **Test Gmail on real Google** (§8), as well as Calendar, Drive, Contacts and Tasks; new-mail wake-ups need a per-person switch.
5. **A second chat app, and binding two apps to the same user** (ask for a one-time code in the app already bound, and send it to the bot in the new app).
6. **Workspace** (capy's `bot/workspace`), skills, long-term memory consolidation. Older messages are now only in the `messages` table verbatim, where the agent can't look them up itself; it could be given a tool to search old conversation.
7. **Visible usage**: how many tokens were spent each day. Each turn's usage is already recorded in the `turns` table, but there's nowhere to see it.
8. **Before open-sourcing**: choose a license; confirm that the dependencies' licenses (`@earendil-works/pi-ai`, `pi-agent-core`) allow it.

## 11. Relation to capy

Brought over from an earlier private project (capy) and slimmed down: `llm`, `loop`, `gate`, and the scripted model in the tests. Everything else is newly written. capy's to-do cards, follow-ups, personas, schedule ordering and chat tidying were not brought over: they depend on capy's own app UI, or on in-app chat.

Open questions:

- **Prompt language.** The prompts were first written in Chinese and are now in English; they tell the model to reply in the user's language.
- **Model.** Everything runs on DeepSeek for now (carried over from capy's configuration).
- **WhatsApp.** Since 2026-01-15 the official Business API bans services whose main business is a general-purpose AI assistant; the current state hasn't been checked. How this applies to something self-hosted and used only by oneself also needs confirming first.
