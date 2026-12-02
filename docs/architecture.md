# Architecture

Vex is a personal assistant for one owner. A single daemon, `vexd`, serves two windows: personal WeChat and a browser-based WebChat. Both share one workspace, one tool set, one configuration and one approval queue.

Stack: TypeScript (ESM, strict), `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` 1.x for models and the agent loop, `better-sqlite3` (FTS5) for the search index, `croner` for schedules, `@modelcontextprotocol/sdk` for MCP, Vitest for tests.

```
  WeChat (iLink long poll)                 Browser
          │                                   │ WebSocket
          ▼                                   ▼
  ┌────────────────────────────────────────────────────┐
  │ vexd                                               │
  │   channels/wechat      gateway (HTTP + WebSocket)  │
  │            └────────┬────────┘                     │
  │                 SessionManager ── Session ── pi Agent
  │                                      │             │
  │      tools · skills · MCP · memory index · persona │
  │                                                    │
  │   scheduler → scheduled messages, heartbeat,       │
  │               memory consolidation, outreach       │
  └────────────────────────────────────────────────────┘
```

## Modules

| Module | Responsibility |
|---|---|
| `core/` | `Session` (one conversation = one pi `Agent`; serialises messages, steering, interruption), `SessionManager` (create, cache, persist, restore, evict idle WebChat sessions, temporary sessions), `EventBus`, the `TurnController` hooks through which runtime behaviour reaches a session |
| `gateway/` | HTTP and WebSocket server, WebChat static files, token login |
| `channels/wechat/` | iLink long polling, owner check, message delivery, QR login, credential reload |
| `web/` | WebChat front end: session list, chat, approvals, settings, run traces |
| `trace/` | Run traces: one record per run of its model calls, tool calls, approvals, checks and outcome, with the store and the WebChat feed |
| `context/` | System prompt assembly, context compaction, durable memory digests and the request budget |
| `links/` | Original-source reading for shared links and `LinkActionController`, the turn controller that runs the owner's link actions |
| `tools/` | Built-in tools, MCP bridge, `delegate` sub-agent |
| `policy/` | Approval policy, pending approvals and the execution gate |
| `index/` | SQLite FTS5 index over memory files and transcripts; `memory_search` |
| `vault/` | Notes vault: git mirror or folder, note parsing and link resolution, `vault_search` and `vault_read` |
| `vault/wiki/` | LLM wiki over the vault's writable clone, which the vault then reads instead of a mirror: scheduled ingest, batch commits and push, history reconciliation, rollback |
| `scheduler/` | Scheduled messages, heartbeat, consolidation, outreach checks |
| `persona/` | Mood values, rest hours, outreach decision, mood description |
| `skills/` | `SKILL.md` discovery |
| `providers/` | Model resolution and API keys, usage accounting, provider error causes, the TypeSafe Jev link classifier |
| `store/` | Append-only JSONL and atomic file writes |
| `cli/` | The `vex` command |

Dependencies point inward: `channels`, `gateway` and `scheduler` use `core`; `core` uses `context`, `tools`, `policy`, `index` and `persona`. `core` knows nothing about a specific channel.

## Sessions

| Session | Lifetime | Transcript |
|---|---|---|
| WeChat | One permanent conversation; length is managed by compaction | `sessions/wechat.jsonl` |
| WebChat | Many conversations: create, switch, rename, delete; the initial title is derived locally from the first owner message, and explicit renames are preserved | `sessions/web/<id>.jsonl` |
| Device | One permanent conversation for a desk device, only when `device.token` is set; its prompt asks for short spoken replies | `sessions/device.jsonl` |
| Temporary | Heartbeat and memory consolidation; destroyed, with the transcript, when the run ends | `sessions/runs/<id>.jsonl` while running |

Conversation history is per session; workspace, tools and configuration are global. Sessions run concurrently.

## Agent loop

- An idle session starts a run with `agent.prompt()`. A message arriving during a run is injected before the next model call (steering). A message arriving while a run is finishing starts the next run.
- `/stop` on WeChat or the stop button in WebChat aborts the run.
- WebChat streams text, tool status and sub-agent progress. WeChat receives the reply that ends the turn when the run ends (text the model writes alongside tool calls is not sent), plus a "processing" notice when a run exceeds 15 seconds (not for proactive turns).
- Model failures are retried up to three times with backoff, then reported to the originating window. Tool failures are returned to the model as error results.

### System prompt

Each run profile has an explicit section list rather than a shared background catch-all:

| Profile | Prompt content and tools |
|---|---|
| Interactive | Base instructions, `SOUL.md`, `USER.md`, `MEMORY.md`, skills, the notes-vault section when configured, available tools, then mood, the scheduler's live task list and current time/source window |
| Heartbeat and owner-started task | Owner context (`SOUL.md`, `USER.md`, `MEMORY.md` and skills), workspace, the run's instructions and broad tools, then the live task list and current time |
| Consolidation | `USER.md`, `MEMORY.md`, workspace and consolidation instructions, workspace-only tools and current time; no resident persona or live task list. Scheduled tasks remain scheduler-owned and stay out of `MEMORY.md` and `USER.md` |
| Watchdog | Workspace, watchdog instructions, its read/search/trace/report tools and current time; no resident persona, memory or task list. `memory_search` remains available when a trace points to memory |
| Wiki | The existing compiler-only instructions, `llm-wiki` skill and current time |

Resident files are truncated at their line limit (200, 200, 100) with a note asking the agent to shorten them. Stable sections precede changing mood, schedule and time sections. The builder runs before every provider request, not once per session or turn, so file, skill, mood, schedule and time changes are fresh without a semantic or provider-specific prompt cache.

Messages that did not come from the owner are marked in the text the model sees: `[Scheduled task "name"]`, `[Missed scheduled task "name", originally due time]`, and a proactive-chat marker. The instructions for the heartbeat, memory consolidation and proactive chat are built in.

A Wiki compiler receives only `vault_search`, `vault_read`, `wiki_write`, and `wiki_edit`. It does not retrieve a shared URL: the runtime archives the original and supplies its `raw/` path. Shared links are handled before the model answers (see Link actions below). Delegates retain their self-contained task prompt.

### Compaction

When the projected history exceeds `compaction.threshold` of the context window (hard limit: the smaller of 85% and the window minus the model's output reservation), or the working history reaches 512 messages or 8 MiB of serialized data:

1. Digest: one background-model leaf call returns strict JSON with a nonempty context `summary` and a possibly empty `memory` delta. The existing summary is supplied separately and never mined for new memory. Oversized input is split into leaf digests; merge rounds receive only leaf summaries, while memory deltas are concatenated in transcript order.
2. Checkpoint: a UUID, merged summary and combined memory are saved together before the memory is projected into `memory/YYYY-MM-DD.md`. The checkpoint timestamp selects the date, and an HTML `vex-compaction` UUID marker makes the append idempotent under the workspace file lock.

Every leaf digest and summary-merge completion is observed in the triggering run's trace as its own model step, with actual usage added to that run's provider accounting. Compaction has no separate rescue agent or main-model call.

The JSONL transcript keeps every message and is authoritative for both compaction outputs. Completed runs release durably summarized messages and condensed tool payloads from memory. The recent model window is bounded by 512 messages and 8 MiB, with one complete turn retained even if it exceeds these limits; tool calls and results are never separated. Without compaction, the model sees only this recent window. The request budget still checks every assembled provider request.

Session restoration streams the transcript into a bounded window. An older prefix without a saved summary is digested from disk in batches on the next model request. A restored checkpoint whose memory has not been projected is appended locally without another model call, including after a crash; repeated recovery cannot duplicate the marked entry. Legacy checkpoints without a UUID or memory restore unchanged and are never backfilled by a model. Checkpoints use absolute transcript message indices, so recovery resumes after the last saved batch. A failed digest does not mark the missing prefix as summarized and is not retried within the same run or for five minutes. A daily-note projection failure is reported without invalidating the saved checkpoint or activating that model-failure throttle.

WebChat opens the latest history page and loads older pages through “Earlier messages”. Each page contains at most 100 rendered items and approximately 1 MiB, retaining at least one complete item. The optional `before` cursor on `open` refers to a rendered-item index, so new messages do not shift existing cursors. Historical pages scan a fixed transcript snapshot with bounded memory, starting from the nearest indexed byte offset (one every 1,000 items, extended as the transcript grows and rebuilt if it is rewritten).

Messages are rendered to plain text for estimation and summarisation (tool results capped, images counted as a placeholder).

Before each provider call, Vex reserves the configured output allowance and applies a conservative local input estimate to the assembled prompt, tools, messages, and image payloads. Tokenization and image accounting vary by provider, so the estimate is a local guard rather than a provider billing count.

## Tools

| Tool | Notes |
|---|---|
| `read`, `write`, `edit`, `grep`, `find` | Relative paths resolve inside the workspace |
| `bash` | Runs in the workspace; inherits only an environment allowlist plus `bashEnvPassthrough`; with `tools.sandbox.mode: workspace`, runs under Landlock through `native/vex-sandbox.c` and refuses commands when the sandbox is unavailable |
| `web_fetch` | Reads public pages and returns a JSON receipt with an excerpt (see Security) |
| `web_search` | Tavily, SearXNG, Brave Search or DeepSeek Search, as configured |
| `memory_search` | FTS5 search over memory files and transcripts |
| `vault_search`, `vault_read` | Search and read the notes vault (read-only); registered only when `vault` is configured |
| `feel` | Records a temporary mood change |
| `schedule` | Create, list, delete scheduled messages |
| `delegate` | Isolated sub-agent, depth 1, inherits approvals; returns its final reply and usage |
| `trace_query` | Read-only: `list` recent runs (by text, source, or failed only) or `read` one run's condensed steps |
| `background_task` | Owner conversations only: `start` returns a task id at once and the task runs in its own `run:<id>` session on the main model with the conversation's tools except `background_task`; `list` and `stop` manage running tasks (at most 3). WebChat shows the running tasks under the approval cards, each with its conversation, start time, its trace and a Stop button. When a task ends, its conversation receives a `background task` message, `[Background task "<title>" finished]` with the reply or `[Background task "<title>" failed]` with the reason, and answers it. A stopped task reports nothing; tasks do not survive a restart |
| `wiki_ingest`, `wiki_write`, `wiki_edit` | Read and archive shared links, or compile Wiki pages; registered when Wiki is enabled |
| `mcp__<server>__<tool>` | Tools from MCP servers (stdio or Streamable HTTP) |

`read` streams the file line by line and returns at most 1 MB of text per call, ending with the offset to continue from; a single selected line over 1 MB is refused. `grep` skips files over 1 MB and executes in a worker with a five-second deadline; cancellation terminates the worker. Memory indexing reads session JSONL in bounded batches, skips records over 1 MB with a warning, and indexes only the first 1 MB of a larger memory file, up to its last complete line, with a warning.

MCP tool names are mapped to `[A-Za-z0-9_-]{1,64}` with the original name kept for calls; collisions get a hash suffix. Server names are limited to letters, digits and hyphens (32 characters). A dropped connection is retried with exponential backoff; an HTTP server that rejects the session triggers a reconnect. Calls fail with an error result while disconnected.

### Approval

Each tool resolves to `allow`, `ask` or `deny` (`deny` hides the tool from the model).

| Tool | Default |
|---|---|
| `web_fetch`, `web_search`, `memory_search`, `feel`, `schedule`, `delegate`, `background_task`, `trace_query`, `wiki_write`, `wiki_edit`, `wiki_ingest` | allow |
| `wiki_bootstrap`, `wiki_rollback`, `wiki_rebuild` | ask, confirmed on every call |
| `read`, `grep`, `find` | allow inside the workspace and the bundled skills directory (real paths), ask elsewhere |
| `write`, `edit` | allow inside the workspace (real paths), ask outside |
| `bash`, MCP tools | ask |

`ask` publishes a numbered request to WeChat and every open WebChat window. The first answer wins: WebChat buttons, or `/y 3` (allow), `/ya 3` (always allow in the session: for `read`, `write`, `edit`, `grep` and `find` the one real path asked about, for `bash` one simple read-only program such as `ls`, `cat` or `grep`, otherwise the tool; every other shell command, including `git`, `sed`, `find` and anything compound, is asked every time), `/n 3` (deny) on WeChat. The number may be left out only while a single request is pending; with several, a bare answer is refused and the pending requests are listed, so an answer never lands on a request other than the one meant. Each answer is confirmed with the request's number and summary. Requests unanswered after ten minutes are denied. A run the runtime starts (proactive chat, scheduled turns, heartbeat, wiki compilation) has no owner to answer, so until an owner message joins it a tool that needs approval is refused at once, with a reason telling the model to continue without it; tools allowed by policy, or always allowed earlier in the session, still run. A background task was started by the owner, so its approvals are asked as usual, labelled `background task "<title>"`. Sub-agents use their parent's gate; consolidation may only touch workspace files.

Notifications the runtime delivers (wiki results, link-action outcomes, heartbeat reports) are kept in the transcript as assistant messages and labelled in model requests as already delivered, so the model does not restate them.

### Link actions

With the wiki enabled, an owner message containing links is handled in three steps before the model writes its reply:

1. **Intake.** Each link's intent is classified once: `archive`, `read` or `defer`, against the owner's standing preference `links.defaultIntent` (archive unless told not to, or read unless asked to save). Jev answers when it is enabled; otherwise, or when Jev is unsure, the main model answers a bounded JSON question. Only a confident answer counts.
2. **Action.** The runtime calls `wiki_ingest` (archive) or `web_fetch` (read) for each confidently classified link, as the run's first steps, through the normal policy and approval gate. A deferred link, or one whose tool is unavailable, is left to the model.
3. **Result.** The tool result is in the conversation when the model answers. The owner is told directly about what no wiki run reports: a refused or failed call, a source that could not be read, a metadata-only page, or an archive waiting for bootstrap review. The wiki reports its own compile and publish results.

The model may not archive a link the owner confidently declined, or archive the same link twice in one request. Replies are not inspected: what the runtime did reaches the owner from the runtime itself.

### Link reading

The bundled link reader (`skills/link-reader/scripts/read.mjs`) picks a platform from a link or pasted share text and reads it through that platform's public endpoints. Owner-facing reads use the programmatic reader; manual skill-script runs use `bash` and its approval policy. Only the platform's own domains are contacted, with the same public-address checks as `web_fetch`.

| Platform | Metadata | Text |
|---|---|---|
| Bilibili | title, author, duration, description, cover (signed `wbi` API; `b23.tv` short links resolved) | Subtitles; AI subtitles usually need `links.bilibili.sessdata` |
| YouTube | title, author, duration, description (innertube player API) | Captions, preferring the owner's language and manual tracks over automatic ones |
| Douyin | author and caption from the pasted share text (the caption may be cut by Douyin), publish date and likes from the share page; no duration or counts | None |
| Xiaohongshu | title, author, tags, counts (share page state; `xhslink.com` and `xhslink.cn` short links resolved) | The note body |
| WeChat | title and account name (`mp.weixin.qq.com` article page, up to 10 MB) | Article body converted to Markdown; scripts, styles and surrounding page text are excluded |

Text is summarised by the background model: up to 12,000 characters in one call, longer text in 8,000-character parts (four at a time) merged into one summary, up to 500,000 characters. `summarize: false` returns the original instead, cut at 30,000 characters; a failed summary falls back to the first 20,000.

A Bilibili or YouTube video without subtitles is transcribed when `stt` is configured: the audio is fetched (Bilibili's own audio stream, or YouTube through `yt-dlp`), re-encoded by `ffmpeg` into mono MP3 parts of `stt.chunkMinutes` (10) minutes, and each part is sent to the speech-to-text service, three at a time (an OpenAI-compatible `/audio/transcriptions` endpoint, or Base64 audio through MiMo's `/chat/completions`); the joined text then goes through the same summary. Videos longer than `stt.maxMinutes` (90) are not transcribed. Douyin and Xiaohongshu are never transcribed.

## Memory

- Writing: the agent edits Markdown files directly. Events and conversation notes go to `memory/YYYY-MM-DD.md`, stable facts about the owner to `USER.md`, lasting facts and decisions to `MEMORY.md`, persona changes to `SOUL.md`. The agent's `write` and `edit` calls refuse to take `MEMORY.md` past 100 lines or 32 KB.
- Indexing: `index.sqlite` holds chunks of `memory/*.md`, `MEMORY.md`, `USER.md` and WeChat/WebChat transcripts (not temporary runs, not scheduled or proactive markers). Runs of Chinese, Japanese or Korean text are indexed as single characters and overlapping pairs. Updates are incremental: only bytes appended to a transcript are read, and a rewritten file is re-indexed. The index is versioned and rebuilt when the version changes or the file is corrupt.
- Retrieval: `memory_search(query, limit?, scope?)` with scope `memory`, `sessions` or `all`; results are snippets with source, date and session, ranked by BM25. A hit from a past conversation also carries `run`, the trace id of the run that produced the message: every transcript record written during a run is stamped with it (`vexRun`), so `trace_query read <run>` follows a remembered sentence back to the model calls, tool calls and files of the run behind it. A background task's report leads on to `trace_query list source=task`, which lists task runs under their titles with the task id in the session (`run:<id>`).
- Consolidation: at `memory.consolidateAt` (03:00), the workspace detector reads at most the seven current daily notes and hashes their exact contents. Empty windows and windows whose content hashes match `state/consolidation.json` stop locally; a note leaving the rolling window is not new work. Only new or changed material opens a temporary session to read those notes plus `MEMORY.md` and `USER.md`, merge duplicates, remove stale entries and keep `MEMORY.md` under 100 lines. The content snapshot advances atomically only after a successful, non-aborted run; record-only admission does not advance it. Consolidation sends nothing to the owner.

## Notes vault

`vault/` gives the agent read-only access to a Markdown notes folder. Its source is either a folder (`vault.path`, read in place) or a git repository (`vault.url`). For a repository, `GitMirror` keeps a clone in `<data dir>/vault/<hash of url and branch>/`, fetches and resets to the remote when a vault tool runs and the last attempt is more than a minute old, and falls back to the last copy with a note in the tool result when an update fails. Git runs with an allow-listed environment; credentials travel only as an `http.extraHeader` in `GIT_CONFIG_*` variables and are scrubbed from any error text.

`Vault` scans the folder on every call (skipping hidden names, symlinks, non-Markdown files and notes over 1 MB), keeping parsed metadata (title, tags, aliases, links) per file keyed by size and modification time, so only changed notes are parsed again. Bodies are read from disk when a search needs them. Backlinks are computed from the links of all notes when a note is read. A note's date is the last git commit time of its file (one `git log` pass, cached per HEAD), or the file time when there is no repository.

`vault_read` accepts only a relative `.md` path without hidden segments, found in the scan, whose real path is still inside the vault. The session system prompt gains a short `Notes vault` section only when a vault is configured.

## Notes wiki

The vault and its wiki are one notes tool. When `vault.wiki.enabled` is set, `vault/wiki/` maintains the only clone of the git-backed vault: `Vault` reads it through `wiki.notesCopy` (`WikiReadCopy`), which fast-forwards it only while no wiki operation holds or waits for the shared lock, and the wiki compiles changed notes into `wiki/` pages. A run holds a lock, reconciles durable state from commit trailers (`Vex-Batch`, `Vex-Kind`, `Vex-Scan-Base`) and an in-flight marker, then opens a temporary agent run whose only tools are `vault_search`, `vault_read`, `wiki_write` and `wiki_edit`. The batch is one commit, pushed unless it is the bootstrap preview. The runtime only notifies the owner about a preview; publishing or rejecting it goes through `wiki_bootstrap`, whose `ask` policy makes the owner confirm in the ordinary approval prompt. `wiki_rollback` reverts the last committed batch, or discards an unpublished one. `wiki_rebuild` commits and pushes a reset (`Vex-Wiki-Reset`) that removes the `wiki/` pages; reconciliation reads history only back to the newest reset, and ignores durable state and the bootstrap ref from before it, so the next bootstrap compiles every note and archived `raw/` source into a new preview. Vex writes only `wiki/` and `raw/`; the daemon clamps general `write`/`edit` out of the whole vault, and `wiki_write`/`wiki_edit` validate every path against the owned subtrees.

What each part of the wiki engine protects against, so it is not mistaken for incidental complexity:

| Mechanism | Failure it covers |
|---|---|
| `WikiLock` | Two wiki operations (a scheduled run, an ingest, a rollback) changing the clone at once; vault reads never wait for it |
| In-flight marker with file fingerprints (`.git/vex-wiki-inflight.json`) | The process dying between writing pages and committing them, or between committing and publishing; on restart the batch is finished or undone, and a file someone else changed meanwhile is left alone |
| Commit trailers (`Vex-Batch`, `Vex-Kind`, `Vex-Scan-Base`, `Vex-Rollback`, `Vex-Wiki-Reset`) and reconciliation | The state file being lost or stale: the scan cursor, the last batch and the bootstrap state are rebuilt from history |
| Rebase before push, then fingerprint checks | Notes pushed from the owner's other devices while a batch was compiling |
| Bootstrap ref and preview | The first, largest batch being pushed before the owner has seen it (`wiki_bootstrap`) |
| Rollback expectations | Reverting a batch twice, or reverting over later edits to the same pages (`wiki_rollback`) |
| Reset trailer | Rebuilding from scratch without old batches, cursors or previews leaking into the new wiki (`wiki_rebuild`) |

## Mood and rest hours

`state/mood.json` holds three values from 0 to 100, shared by both windows.

| Value | Start | Over time | Per owner message answered | Proactive chat |
|---|---|---|---|---|
| energy | 80 | −4 per hour awake, +12 per hour during rest hours (`persona.sleep`) | −1.5 | |
| mood | 60 | Returns toward 60; the distance halves every 4 hours | Moves 5% of the way to 100 | +6 when the owner replies within two hours, −8 when not |
| social | 50 | +5 per hour | −15 | |

Changes are computed lazily from elapsed real time, including time the daemon was stopped.

`feel` adds a temporary change: mood and energy deltas of −30 to +30 lasting up to 24 hours, fading linearly; at most five at once. The system prompt turns the values into concrete guidance, and says nothing in the normal range:

| Range | Guidance |
|---|---|
| energy 40–69 | Keep small talk brief |
| energy 20–39 | Short replies, no new topics, offer to continue anything long later |
| energy below 20 | Small talk in a sentence or two unless the owner needs more |
| mood 80 and above | Playful and warm, emoji, riff and ask back |
| mood 35–54 | Calm tone, few emoji or jokes |
| mood below 35 | Say little in a plain tone, no emoji or jokes, no asking to be comforted |

Lingering feelings are named with their reasons, and social above 50 adds a wish to chat. Energy and mood change only the tone and length of small talk; requested work is always done completely. During rest hours the prompt asks for sleepier, shorter replies; the owner is still answered.

Proactive chat: every `checkEvery`, vexd starts a conversation on WeChat when all of these hold — outside rest hours, social above `socialThreshold`, no owner message and no proactive chat for `quietHours`, fewer than `dailyLimit` today, the WeChat session idle. Its built-in prompt carries the current time, how long the owner has been quiet and how many proactive chats were started today, so no two prompts are identical (an identical one makes the model copy its previous reply from the history); the prompt is not sent to the owner, the reply is. The owner's reply within two hours lifts mood; silence lowers it (see the table above).

## Scheduler

| Task | Behaviour |
|---|---|
| Scheduled message | Fields: name (unique), rule (`cron`, `every`, or `once`), prompt, target (`wechat` or a WebChat session), enabled. Stored in `schedules.json`. Delivered as a marked user message into the target session. A deleted WebChat target falls back to WeChat. A run still in progress skips the next trigger. |
| Missed tasks | At startup, a missed one-time task is delivered once as a "missed" message and disabled. Recurring tasks move to their next time without delivery. |
| Heartbeat | Every `heartbeat.every` inside `activeHours`, if `HEARTBEAT.md` has content: a temporary session checks the list. The run reports through its `heartbeat_report` tool: `notify: false` is silent, `notify: true` sends its message to WeChat and appends it to the WeChat history. A run that never calls the tool falls back to its reply, which is silent only when it is `HEARTBEAT_OK` and nothing else. |
| Watchdog | Every `watchdog.every` (default `1h`) inside the heartbeat's `activeHours`, unless `watchdog.enabled` is false. The runtime picks the runs since the last check that ended in an error, were interrupted or whose WeChat reply was not delivered, leaving out the watchdog's own runs; with none, no model is called. Otherwise a temporary session on the background model, with only `trace_query`, `read`, `grep`, `find`, `memory_search` and `watchdog_report`, looks into them and reports like the heartbeat: `notify: true` sends its message to WeChat and appends it to the WeChat history. A check that fails covers the same runs next time. The first check after a start also covers the interval before it. |
| Consolidation | See Memory. |
| Outreach check | See Mood. |
| Wiki | At `vault.wiki.every`, and once a minute for work the wiki may start at any time (a pending bootstrap). |

Built-in work and the owner's tasks share one timetable. The scheduler sleeps until the earliest deadline (at least one second, at most one minute, so a changed clock is noticed) and re-arms whenever a task is created, changed or deleted.

A corrupt `schedules.json` is moved aside as `schedules.json.bad-<timestamp>` and the daemon starts with no tasks.

## Recorded triggers

Work that Vex starts on its own is one of seven trigger sources, each named after its trace source: `scheduled task`, `missed scheduled task`, `heartbeat`, `proactive chat`, `consolidation`, `wiki`, `watchdog`. `triggers/index.ts` holds the registry of them, with the mode each starts in (`act` for all seven) and the lookup that refuses a source it does not know. A source set to record keeps its schedule and its trace source but does nothing: after local admission and before it would run, it hands its request to the trigger log, which writes the source, a title and the text it was about to use (the prompt, the `HEARTBEAT.md` it read, the runs a watchdog check would have looked into) to `triggers.jsonl` and refuses the work. A source registered as `record` acts only once `triggers.allow` names it; `triggers.recordOnly` wins if a source is in both lists.

The log keeps the newest hundred records in memory for the WebChat panel under the approval cards, where each record expands to the text the source would have sent, so a source can be watched before it acts. Records are kept seven days, like a run trace, and the file is rewritten with the newest two thousand once it holds five thousand. Text is cut at 4000 characters.

The scheduler checks heartbeat and due-task admission before launch; consolidation, outreach, Watchdog and Wiki run their domain predicates before admission. A wakeup with no locally detected work creates no session, run trace, trigger record or provider call, and reports its fixed source and reason through a debug log. Record-only work is different: it was admitted and is visible in `TriggerLog`, but does not run. A recorded watchdog check moves its window on, since nothing looked into those runs and they should not be offered again; recorded consolidation leaves its content cursor unchanged. A finished background task is not a trigger: its report answers what the owner asked for, so it is always delivered.

## WeChat channel

The channel talks to the iLink OC API (`getupdates` long polling with a persisted cursor, `sendmessage` with the stored context token). Only the owner's messages are handled; everyone else, including groups, is ignored. The owner is the account that scanned the QR code unless `wechat.ownerId` is set.

`credentials.json` is the source of truth. Whoever writes it — vexd's own QR login, `vex wechat login`, or another container sharing the data volume — takes effect within seconds without a restart. While WeChat is enabled but unlinked, or after the session expires (error −14), vexd prints a QR code to its output and gives up after three expiries until `vex wechat login` is run. Long-poll timeouts count as empty polls; connection errors back off from one to sixty seconds.

## Device channel

A desk device (or the service that speaks for it) connects to `/device/ws` on the gateway port with `Authorization: Bearer <device.token>`. The token is separate from `web.token` and grants nothing else: no other session, no approvals, no settings. A request carrying an `Origin` header is refused, since a browser always sends one; a wrong token locks the endpoint for one second. One connection is kept; a new one closes the previous.

| Direction | Message |
|---|---|
| Device → vexd | `{type:"send", id, text}` (the client's `id` makes a resend harmless), `{type:"stop"}` |
| vexd → device | `hello {busy}`, `accepted {id}` once the message is in the transcript, `busy {busy}`, `reply {ids, text, status}` with `status` `ok`, `interrupted` or `error`, `needs_approval {tool, summary}`, `error {message}` |

Like WeChat, the device receives the reply that ends each turn, without the text written alongside tool calls. `ids` lists the device messages a reply answers and is empty for messages Vex starts itself, such as a schedule created from the device, which delivers back to it. Stopping answers the messages it discarded with an empty `interrupted` reply. Replies made while no device is connected are kept in memory (the latest 20) and sent on reconnection. Approvals for the device session appear in WeChat and WebChat as usual; the device is only told that one is waiting.

## Gateway and WebChat

- Listens on `127.0.0.1` by default. A non-loopback host requires `web.token`; login sets an HttpOnly cookie. Host and Origin headers are checked, and failed logins are rate limited.
- The WebSocket protocol is defined with TypeBox schemas shared by both ends: send, stop, session management, approval answers, stopping a background task, status and settings requests, config and workspace file (`SOUL.md`, `USER.md`, `MEMORY.md`, `HEARTBEAT.md`, `memory/YYYY-MM-DD.md`) read/save, the daily note list and run trace listing, reading and watching from the client; text deltas, completed messages, tool start/update/end, approval requests and invalidations, the running background tasks, the recorded triggers, trace events, notices and errors from the server.
- Settings edits go through a fixed list of keys. The server applies them to `config.yaml` as a YAML document edit (comments and unmanaged keys survive), validates the result, and applies it (instantly for skill-read settings, otherwise by restarting the process in place after running turns finish; a configuration that cannot start is rolled back and the reason is shown in the status line); secrets are reported only as set or unset. Status (model, WeChat state, mood values) is polled every 20 seconds.
- The front end is static files served by vexd; there is no front-end build step. Assistant replies are rendered from Markdown (headings, lists, tables, code blocks with a copy button, links) into DOM nodes without `innerHTML`, and only `http`, `https` and `mailto` links are active. On phones the session list is a drawer under a top bar, inputs are 16 px so browsers do not zoom, and Enter starts a new line (the send button sends); light, dark and system themes are stored in the browser.

## Run traces

Every run of every session, temporary ones included, is recorded as a trace: what started it (owner message, proactive chat, scheduled task, heartbeat, consolidation, wiki, background task, watchdog), each model request with its estimated context (system prompt, tool schemas, conversation), time to first token, duration, usage, stop reason, thinking, reply text and tool calls, each tool call with its arguments, result and duration, approval waits and blocks, budget outcomes, retries, compactions, steered messages, a `delegate` sub-agent's steps under its call, the outcome and, for WeChat, whether the reply was delivered.

- Each run is one JSONL file under `traces/`, with run summaries in `traces/index.jsonl`. The transcript record of every message a run produces carries the run id, which is how a memory hit names the run it came from. Model requests are recorded where they leave for the provider, so link-intent classification and each direct compaction completion appear as their own steps; a system prompt is stored only when it differs from the previous request's. Local title derivation and no-work checks make no provider request and no run trace.
- Payload fields are redacted with the configured secrets and cut to fixed lengths (system prompt 64 KiB, tool results, thinking and reply text 16 KiB, arguments 8 KiB); a run stores at most 4 MiB of events, then only its end. Runs older than seven days are deleted, and a run that never ended (the daemon stopped) is listed as interrupted.
- The WebChat Traces page lists runs newest first with source and error filters and a full-text search over the stored traces. A run opens as a waterfall: model calls on a shared time axis, tools under the call that requested them, sub-agent steps under their delegate call; each step expands to its full payload, and a running run updates live.

## Security

| Area | Measure |
|---|---|
| Web access | Loopback by default; token required otherwise; Host/Origin checks; payload limit; one failed login per second from each address, so another address cannot lock the owner out (behind a reverse proxy all requests share its address) |
| Device access | Off without `device.token`; separate bearer token limited to send and stop in the device session; Origin refused; one failed attempt per second from each address |
| `web_fetch` | Only public HTTP(S) addresses. Loopback, private, link-local, carrier-grade NAT, documentation and metadata ranges are blocked, including IPv6 mapped and tunnel forms. DNS answers are validated at connection time, redirects are re-checked (at most five), size is capped at 2 MB, and responses are decoded with their declared charset |
| MCP | stdio servers receive a minimal environment; output is labelled untrusted |
| Files | Workspace path checks use real paths, so symlinks cannot leave the workspace unnoticed |
| Secrets | `config.yaml` and WeChat credentials are `0600`, their directory `0700` |
| Shell | Environment allowlist; `ask` by default |

## Errors

| Situation | Handling |
|---|---|
| Model call fails | Up to three retries (1, 2 and 4 seconds apart; 10, 20 and 40 seconds when the provider is overloaded), then the error goes to the window with its recognised cause (overloaded, rate limited, key rejected, server error, unreachable) |
| MCP server unreachable | Skipped at startup, retried in the background |
| Wiki clone fails | Startup continues; the clone is retried in the background no sooner than a minute later |
| WeChat poll fails | Reconnect with backoff |
| WeChat session expired | QR login in vexd or `vex wechat login` |
| Approval times out | Denied |
| Heartbeat, consolidation or outreach fails | Logged; next trigger tries again |
| `mood.json` corrupt | Warning, rebuilt from defaults |
| Search index corrupt | Deleted and rebuilt from workspace and transcripts |
| Unreadable skill | Skipped with a warning |
| Shutdown | Sessions aborted, scheduler stopped, WeChat and MCP closed, HTTP server closed; one failing step does not stop the rest |

## Tests

Vitest, with failing tests written first. Core and context tests inject a scripted model through pi's `streamFn`; the index, persona and scheduler use temporary directories and injectable clocks; gateway tests use real HTTP and WebSocket connections; WeChat tests use a local fake iLink server; tool tests run real file and shell operations and a local MCP server. `npm run lint` and `npm test` gate every commit.
