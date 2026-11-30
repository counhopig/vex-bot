# Event-driven autonomy and token accounting — design

**Date:** 2026-11-30
**Source:** owner discussion about token use, hidden background calls, emotional continuity, memory continuity and autonomous work.
**Status:** awaiting owner approval.

## Intent

Vex should remain a persistent, autonomous assistant without treating periodic model calls as the price of being alive. Emotional state and memory must survive between turns; autonomous work must still run when there is real work to do. Model calls should be the execution step for admitted work, not a polling mechanism.

The chosen direction is **event-driven autonomy with durable local state**. The implementation should be the smallest coherent architecture that expresses this boundary, not a collection of interval tweaks.

## Owner priorities

1. Preserve emotional continuity.
2. Preserve memory continuity.
3. Preserve autonomous handling of real tasks.
4. Reduce unexplained background calls and repeated token use.
5. Prefer the most elegant and useful implementation over the smallest diff.

Proactive chat is not one of the three essential capabilities. It remains supported and independently configurable, but this design does not use it to simulate continuity or make it the main optimization target.

## Current state

- `Persona` already advances energy, mood and social state locally. Its 30-minute scheduler check does not inherently require a model; `createOutreachCheck` calls one only after local outreach predicates pass.
- Heartbeat already avoids a model outside active hours or with a blank `HEARTBEAT.md`.
- Watchdog already avoids a model when there are no anomalous runs.
- Wiki already detects repository changes before creating compiler runs.
- Daily consolidation is the exception: it creates a model run every day even when there are no new daily notes.
- Compaction currently reads the same old material through two different model paths: a main-model `Agent` performs memory rescue with an append tool, then the background model generates the context summary. This creates extra requests, tool turns and two failure protocols.
- New WebChat titles use a separate background-model request outside the run trace.
- Compaction's direct `completeSimple` calls are not represented by the ordinary `tracedStream` path, so the trace and provider-usage views do not fully explain all model consumption.
- `backgroundPrompt` gives every background profile the same resident `SOUL.md`, `USER.md`, `MEMORY.md`, schedule and tool-name sections, even where they are irrelevant.

## Goals

1. **No work, no model run:** every built-in autonomous source performs local admission before a session, trace or model request is created.
2. **One compaction digest:** one background-model leaf call produces both the updated context summary and the durable memory delta for previously undigested messages.
3. **Durable memory recovery:** a successfully saved compaction checkpoint contains everything needed to project its memory delta into the daily note without another model call, including after a crash.
4. **Explainable consumption:** every model request made by a run appears in that run's trace with estimated context and actual provider usage.
5. **Profile-specific context:** a run loads only the resident material needed for its contract. Autonomous tasks keep the tools their contract requires.
6. Preserve the current transcript, absolute compaction indices, bounded model window, owner delivery, approvals and shutdown semantics.

## Non-goals

- No generic event-bus, workflow engine, semantic cache, vector database or new agent framework.
- No removal or dynamic hiding of tools from owner tasks or Heartbeat merely to make requests smaller.
- No change to proactive-chat defaults, cadence, persona equations or delivery behavior.
- No provider-specific prompt-cache API. Stable prompt ordering may improve provider prefix caching, but correctness must not depend on it.
- No change to Wiki recovery, link routing, browser architecture or schedule persistence beyond the consolidation hooks described here.
- No promised percentage saving without a before/after measurement.

## Anti-goals

- A single periodic “think” run that handles unrelated memory, mood, watchdog and task concerns together.
- Disabling autonomy by default or requiring the owner to send a message before existing schedules can act.
- Retrying a model when a local file projection can be retried instead.
- Treating `TriggerLog` as a work detector. It remains the owner's act/record policy, applied after real work is found.
- Claiming that shorter prompts alone reduce total tokens when extra model calls could offset the saving.

## Approaches

### A. Configuration-only reduction

Use a cheaper `backgroundModel`, longer intervals and existing source switches.

This is useful operational guidance but does not fix daily empty consolidation, duplicate compaction reads, irrelevant prompt sections or incomplete accounting. It is not the implementation.

### B. Event-driven autonomy with durable checkpoints (chosen)

Keep `Scheduler` as the clock, domain services as work detectors, `sessionFactory` as the run assembler and transcripts as durable execution history. Add the missing consolidation detector and make compaction produce one durable dual-purpose digest.

This extends patterns already proven by `Wiki.dueWork` and `createWatchdog`; it does not introduce a parallel runtime.

### C. One autonomous reflection loop

Periodically give all background concerns to one model run.

It can amortize some prompt overhead but creates a large context, couples unrelated failures and makes admission less explainable. Rejected.

## Design

### 1. Separate finding work from executing it

Every autonomous source follows this order:

```text
cadence or event
  -> local domain predicate
  -> no work: stop without creating a session or trace
  -> TriggerLog act/record policy
  -> sessionFactory run profile
  -> provider request
  -> durable completion cursor updated only after success
```

The existing local predicates remain in their domain:

| Source | Admission evidence | Change |
|---|---|---|
| Owner schedule | Due schedule persisted by `Scheduler` | None |
| Heartbeat | Active hours and nonblank `HEARTBEAT.md` | None; time-sensitive checks must not be skipped merely because the previous answer was quiet |
| Proactive chat | Existing persona, WeChat and quiet-period predicates | None |
| Watchdog | Failed, interrupted or undelivered runs | None |
| Wiki | Pending bootstrap or repository changes | None |
| Consolidation | New or changed daily-note content since the last successful consolidation | Add the missing detector |

Add `consolidation` to the built-in trigger sources with default mode `act`. Record-only consolidation must not advance its completion cursor. No-work checks create no trigger record.

#### Consolidation ownership

Move consolidation-specific file scanning, prompt construction and completion tracking out of `Scheduler` into `src/workspace/consolidation.ts`. The scheduler receives narrow hooks analogous to Wiki:

- `consolidationWork(now): Promise<ConsolidationWork | null>`;
- `runConsolidation(work, signal): Promise<void>`.

`ConsolidationWork` carries the prompt and the exact source fingerprints admitted by the detector. The workspace service owns the prompt and fingerprints; `daemon.ts` supplies the model-run function and `Scheduler` owns only cadence and serialization.

The completion state lives in `state/consolidation.json` and contains a schema version plus content SHA-256 fingerprints for daily notes considered by the last successful run. The detector reads at most the same seven dated files the run will name:

- a file absent from the completion state or whose content hash differs is new work;
- an unchanged seven-day window produces no work;
- files leaving the rolling window do not by themselves create work;
- no files and no previous state produce no work;
- a failed or aborted run leaves the prior completion state intact, so the material is eligible again at the next cadence;
- completion state is written atomically only after the model run succeeds.

A crash after the run changes `MEMORY.md` but before the completion-state write can repeat a later consolidation. The existing merge/dedup instruction makes that retry safe; the detector must not claim exactly-once model execution.

### 2. Replace rescue plus summary with one compaction digest

Delete the internal memory-rescue `Agent`, its `append_memory` tool and the main-model dependency from `ContextCompactor`. Compaction uses only `backgroundModel` and `CompleteFn`.

For each leaf batch of previously undigested transcript material, request one text result validated as:

```ts
interface CompactionDigest {
  summary: string;      // nonempty; context replacement after merging with any existing summary
  memory: string;       // possibly empty; only durable facts, decisions and unfinished tasks from this leaf
}
```

The model instruction receives the existing summary separately from the new material. It must not emit memory copied from the existing summary. This removes the need for the current `rescuedThrough` cursor: every leaf is, by construction, after the saved compaction frontier.

When the input needs hierarchical merging:

1. Leaf calls produce both a summary and a memory delta.
2. Only summaries go through merge rounds.
3. Memory deltas are concatenated in transcript order and are never sent back for memory re-extraction.
4. The final checkpoint stores the merged summary and all leaf memory deltas.

Malformed JSON, an empty summary, provider failure or abort fails that compaction attempt before any checkpoint or daily-note projection. Existing five-minute/same-run failure throttling remains. No fallback silently discards memory.

#### Checkpoint is the source of truth

Extend `CompactionRecord` with optional fields so old transcripts remain readable:

```ts
interface CompactionRecord {
  kind: "compaction";
  through: number;
  summary: string;
  timestamp: number;
  id?: string;       // random UUID on every new digest checkpoint
  memory?: string;   // the final leaf memory deltas, possibly omitted when empty
  replacements?: { index: number; content: string }[];
}
```

The transcript checkpoint is saved first and atomically records both outputs. The daily note is an idempotent projection of that durable record:

- a record with nonempty `memory` is appended beneath an HTML comment containing its UUID, for example `<!-- vex-compaction:<uuid> -->`;
- the append helper takes the workspace file lock, checks for that UUID and appends only if absent;
- a restored checkpoint with an unprojected memory field is projected locally before the next request, without re-digesting its covered messages;
- a crash before projection is therefore recoverable, and repeated projection cannot duplicate the entry;
- old checkpoints without `id` or `memory` are left as they are and never retroactively sent to a model.

Projection failure does not invalidate an already durable summary checkpoint. It is surfaced through the existing warning path and retried locally on a later open/request. The model must never be called merely to repair a daily-note projection.

The date used for the daily-note path comes from the checkpoint timestamp, not the later recovery time.

### 3. Make every run's model calls visible

Add a `tracedComplete` counterpart to `tracedStream` in `trace/observe.ts`. It uses the same `ContextBreakdown`, `llm_start`/`llm_end` event ids, actual usage fields, error behavior and redacted/bounded trace storage. Observation must not alter provider errors or results.

`Session` wraps the compactor's `CompleteFn` with the current `RunTrace` and adds returned usage to the existing pending provider-usage flush. Leaf digest and summary-merge calls therefore appear as separate model steps in the session run that triggered compaction.

Replace LLM-generated initial WebChat titles with a deterministic local title derived from the first owner message: normalize whitespace, use the first nonempty line, trim surrounding punctuation and apply the existing display limit. Existing titles and explicit renames are untouched. This removes the remaining non-traced convenience-model call rather than creating a synthetic trace for it.

After this change, `completeSimple` has no title-generation caller; within a run, direct completion is confined to the observed compaction boundary. Owner-requested delegates, link classification and streamed runs keep their existing traced paths.

### 4. Build prompts for each run contract

Replace the shared `backgroundPrompt` catch-all with explicit section lists per profile:

| Profile | Resident context | Tools and autonomy |
|---|---|---|
| Interactive | Current owner persona, memory, skills, vault, schedules, time and tools | Unchanged |
| Heartbeat | `SOUL.md`, `USER.md`, `MEMORY.md`, skills, schedules, workspace and time | Unchanged broad tool access plus `heartbeat_report` |
| Owner-started task | Same owner context needed to execute and report the task | Unchanged broad tool access |
| Consolidation | `USER.md`, `MEMORY.md`, workspace and consolidation instructions | Existing workspace-only tools; no resident persona or schedule list |
| Watchdog | Workspace, watchdog instructions and current time | Existing read/search/trace tools plus `watchdog_report`; no resident persona, memory or schedule list |
| Wiki | Existing compiler-only prompt | Unchanged |
| Delegate | Existing self-contained task prompt | Unchanged |

Watchdog can still call `memory_search` when a trace points there; removing always-loaded memory does not remove the capability. Consolidation still receives explicit instructions to keep schedules out of memory and does not need a live schedule list in every request.

Within each prompt, place stable sections before changing mood, schedule and time sections. Rebuild the prompt before every request as today. This is a provider-prefix-cache opportunity, not a semantic cache and not a reason to omit fresh time or schedule state.

Keep `backgroundModel` configuration and its current fallback to the main model for compatibility. Documentation should recommend a deliberately cheaper background model, but Vex must not silently select one.

### 5. Operational evidence

At debug level, log an autonomous check that finds no work with its source and reason (`blank`, `inactive`, `unchanged`, `below-threshold` or `no-anomalies` as applicable). These are local checks, not run traces.

The existing Traces page remains the owner-facing view for actual model work. No new run records are created for skipped work. Documentation must explain the difference between scheduler wakeups, admitted work and provider calls.

## Compatibility and invariants

- Existing transcript messages and old compaction records remain readable; absolute `through` indices do not move.
- `Session.open` still restores a bounded suffix and the latest applicable checkpoint.
- Recent turns, tool-call/result pairing and request-budget enforcement are unchanged.
- `MEMORY.md`, `USER.md` and daily-note formats remain ordinary Markdown apart from the idempotency comment on new compaction entries.
- Scheduled tasks, Heartbeat and owner-started background tasks retain autonomous tool execution and existing approval boundaries.
- Persona state continues to advance locally even when every model source is record-only.
- Temporary background transcripts and their lifecycle remain unchanged.
- Shutdown aborts an in-flight digest; queued transcript writes and trace writes still settle in the existing order.

## Verification

### Admission

- Two consecutive daily consolidation deadlines with no notes produce zero sessions, traces and provider calls.
- Unchanged notes across later deadlines produce no new run.
- A new note and an edited existing note each admit exactly one run; success persists its fingerprints and the next deadline is quiet.
- A failed, aborted or record-only run does not advance fingerprints.
- Existing blank-heartbeat, no-anomaly watchdog, unchanged Wiki and not-due outreach tests continue to prove zero model calls.

### Compaction

- A normal compaction performs one leaf digest request rather than a rescue agent plus a separate summary request.
- The returned summary replaces old context and the memory delta appears once in the dated daily note.
- Large input performs leaf digests plus summary-only merges; no merge round emits or duplicates memory.
- Invalid digest output and provider failure save neither checkpoint nor note and obey the retry throttle.
- Abort saves no new checkpoint or memory entry.
- A checkpoint saved without its note projection is restored and projected with zero provider calls; a second restore does not duplicate it.
- Old records without the new fields restore exactly as before.
- Disk-prefix recovery and retained tool-result replacement keep their absolute-index behavior.

### Accounting and prompts

- Every digest and merge request has matching `llm_start`/`llm_end` events and contributes actual usage to the run summary and transcript provider usage.
- Creating a titled WebChat session performs no title-model request.
- Profile tests assert both required and forbidden resident sections; owner tasks and Heartbeat retain their expected tools.
- Stable prompt sections precede dynamic sections without dropping fresh time or schedules.

### Whole project

Run `npm run lint`, `npm test` and `npm run build`. Add a scripted faux-provider comparison for request counts and estimated context so the structural claims are testable. Use real provider traces for any later statement about billed-token or cost improvement; until then, report only measured request counts and context sizes.

## Implementation order

1. Trace direct completions and replace generated titles with local titles.
2. Add content-gated consolidation and its act/record integration.
3. Replace compaction rescue with durable dual-output checkpoints and idempotent note projection.
4. Split background prompt profiles and order stable sections first.
5. Update architecture, configuration and operations documentation, then run full verification.

Each step is independently testable and shippable. No product implementation begins until this design is approved.
