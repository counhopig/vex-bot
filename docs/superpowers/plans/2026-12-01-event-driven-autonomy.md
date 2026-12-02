# Event-Driven Autonomy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve Vex's emotional state, durable memory and autonomous work while eliminating no-op model runs, duplicate compaction reads and unexplained model usage.

**Architecture:** Domain code admits real work before `Scheduler` creates a run. Compaction writes one background-model digest containing summary and memory to an absolute-index transcript checkpoint, then projects memory into daily notes idempotently. `Session` remains business-rule-free; `sessionFactory` owns each run's prompt and tools.

**Tech Stack:** Node.js 24, TypeScript ESM, Vitest, pi-agent-core/pi-ai, existing JSONL/atomic-file storage. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-30-event-driven-autonomy-design.md`

## Global Constraints

- Relative TypeScript imports end in `.js`; use `node:` for built-ins and preserve strict project conventions.
- Existing messages and compaction records remain readable; absolute `through` indices, bounded windows and tool-call/result pairing do not change.
- No generic event framework, semantic cache, provider-specific cache API or dynamic removal of owner-task/Heartbeat tools.
- No model call may be used to repair a failed daily-note projection.
- Every behavior change starts with a failing test. Each task ends with its targeted tests passing and one focused English Conventional Commit.
- No AI attribution in code, documentation or commits.

## Review Focus

- **Checkpoint saved but process stops before its note append:** reopening must project the saved memory without a model request; Task 4 pins this.
- **Two projections of the same checkpoint:** the per-file lock and UUID marker must leave one entry; Task 4 pins this.
- **Malformed or empty digest JSON:** neither checkpoint nor memory may be saved and normal retry throttling applies; Task 4 pins this.
- **Corrupt consolidation state:** treat it as an empty cursor, admit existing material once and rewrite valid state only after success; Task 3 pins this.
- **Fresh time and schedule changes:** slimming and reordering prompts must not cache or omit current values; Task 5 pins this.

---

### Task 1: Derive New WebChat Titles Locally

**Files:**
- Modify: `src/core/title.ts`
- Modify: `src/core/sessionManager.ts`
- Modify: `src/daemon.ts`
- Modify: `src/web/static/settings.js`
- Test: `tests/title.test.ts`, `tests/session-manager.test.ts`, `tests/web-app.test.ts`

**Interfaces:**
- Consumes: existing `cleanTitle(raw: string): string` and `WebSessionIndex.setTitleIfUntitled`.
- Produces: synchronous automatic titles from the first owner message; removes `createTitleGenerator` and `SessionManagerOptions.generateTitle`. Later tasks have no title-model dependency.

- [ ] **Step 1: Replace model-title tests with local-title behavior**

In `tests/title.test.ts`, retain `cleanTitle` coverage and remove `createTitleGenerator` fixtures. In `tests/session-manager.test.ts`, change the first-reply test to assert that `推荐咖啡` produces title `推荐咖啡`, only one main-model response is consumed, and a second reply does not alter the title. Add coverage for leading blank lines and the 20-character limit. Keep the explicit-rename test; remove the obsolete asynchronous title/rename race test because no asynchronous generator remains.

- [ ] **Step 2: Run the focused tests and confirm the old contract is gone**

Run: `npm test -- tests/title.test.ts tests/session-manager.test.ts`
Expected: FAIL on references to the removed local-title behavior or on the changed assertions before implementation.

- [ ] **Step 3: Implement local titles at the existing index boundary**

Keep `cleanTitle` as the pure formatter and delete `createTitleGenerator`. In `SessionManager`, remove the option and pass only the saved first owner message to `applyTitle`; call `cleanTitle(userText)`, skip an empty result, and keep `setTitleIfUntitled` as the guard for explicit renames. Remove title-generator assembly from `daemon.ts`. Update the background-model settings help so it no longer says the background model writes conversation titles.

- [ ] **Step 4: Verify title and browser-settings behavior**

Run: `npm test -- tests/title.test.ts tests/session-manager.test.ts tests/web-app.test.ts`
Expected: PASS; no test constructs a title model or expects title-generation traffic.

- [ ] **Step 5: Commit**

```bash
git add src/core/title.ts src/core/sessionManager.ts src/daemon.ts src/web/static/settings.js tests/title.test.ts tests/session-manager.test.ts tests/web-app.test.ts
git commit -m "refactor: derive chat titles locally"
```

### Task 2: Trace Direct Model Completions

**Files:**
- Modify: `src/trace/observe.ts`
- Modify: `src/core/session.ts`
- Test: `tests/trace.test.ts`, `tests/compaction.test.ts`

**Interfaces:**
- Consumes: `CompleteFn`, `ContextBreakdown`, `RunTrace`, `Session.currentTrace` and `Session.pendingProviderUsage`.
- Produces:
  ```ts
  tracedComplete(
    complete: CompleteFn,
    current: () => RunTrace | undefined,
    onUsage?: (usage: AssistantMessage["usage"]) => void,
  ): CompleteFn
  ```
  Task 4 continues to receive this wrapper through the existing compaction `complete` option.

- [ ] **Step 1: Add failing direct-completion trace tests**

In `tests/trace.test.ts`, begin a real `TraceStore` run and wrap a faux `CompleteFn`. Assert matching `llm_start`/`llm_end` ids, model and estimated context, actual `input/output/cacheRead/cacheWrite`, returned text, summary token totals and the `onUsage` callback. Add a thrown-provider-error case: record a zero-usage `llm_end`, rethrow the original error and do not call `onUsage`. Reuse the existing system-prompt suppression behavior for an unchanged prompt.

- [ ] **Step 2: Run the trace tests**

Run: `npm test -- tests/trace.test.ts`
Expected: FAIL because `tracedComplete` is not exported.

- [ ] **Step 3: Implement observation without changing completion semantics**

Export `tracedComplete` from `trace/observe.ts`. Share the existing start/finish formatting with `tracedStream` where doing so removes duplication, but do not change stream events. A direct completion has no TTFT unless the provider supplies one. Record all returned usage, including an assistant error result; only thrown errors have no returned usage to forward.

Wrap `opts.compaction.complete` when `Session` constructs `ContextCompactor`, using `this.currentTrace` and adding usage to `pendingProviderUsage`. Do not double-add ordinary assistant-message usage.

- [ ] **Step 4: Pin Session wiring and run focused tests**

Add one compaction-backed Session test proving direct summary usage reaches both the run summary and the transcript's `provider_usage` record. Then run:

Run: `npm test -- tests/trace.test.ts tests/compaction.test.ts`
Expected: PASS, including the new integration assertion.

- [ ] **Step 5: Commit**

```bash
git add src/trace/observe.ts src/core/session.ts tests/trace.test.ts tests/compaction.test.ts
git commit -m "feat(trace): observe direct model completions"
```

### Task 3: Admit Consolidation Only for New Material

**Files:**
- Create: `src/workspace/consolidation.ts`
- Modify: `src/scheduler/index.ts`
- Modify: `src/daemon.ts`
- Modify: `src/triggers/index.ts`
- Modify: `src/web/static/settings.js`
- Test: Create `tests/consolidation.test.ts`; modify `tests/scheduler.test.ts`, `tests/triggers.test.ts`, `tests/daemon.test.ts`

**Interfaces:**
- Produces:
  ```ts
  interface ConsolidationWork {
    prompt: string;
    notes: Record<string, string>; // memory/YYYY-MM-DD.md -> SHA-256 of exact content
  }

  createConsolidation(options: {
    workspace: string;
    statePath: string;
    run: (prompt: string, signal: AbortSignal) => Promise<unknown>;
  }): {
    due(now: number): Promise<ConsolidationWork | null>;
    run(work: ConsolidationWork, signal: AbortSignal): Promise<void>;
  }
  ```
- `SchedulerHooks` replaces `runTemporary` with `consolidationWork(now): Promise<ConsolidationWork | null>` and `runConsolidation(work, signal): Promise<void>`.
- Completion state is `{ version: 1, notes: Record<string, string> }` at `state/consolidation.json`.

- [ ] **Step 1: Write detector and completion-cursor tests**

In `tests/consolidation.test.ts`, cover: no files -> `null`; a new nonblank note -> work naming all seven dates; an unchanged later window -> `null`; edited content -> work; a file leaving the seven-day window alone -> no work; failed/aborted run -> old cursor retained; corrupt state -> existing notes admitted and valid state written after success. Assert exact content hashes, not mtimes, drive admission.

- [ ] **Step 2: Run the new suite**

Run: `npm test -- tests/consolidation.test.ts`
Expected: FAIL because `workspace/consolidation.ts` does not exist.

- [ ] **Step 3: Implement the workspace-owned detector**

Implement `createConsolidation` with the interface above. Read only the seven dates supplied to the prompt, ignore missing/blank notes as material, hash exact file contents and preserve the existing prompt's merge/dedup and schedule-exclusion instructions. Await the injected run before atomically replacing completion state. Treat missing, invalid or wrong-version state as an empty cursor.

- [ ] **Step 4: Wire admission before act/record policy and execution**

In `Scheduler`, replace unconditional prompt construction with `consolidationWork(now)`, return immediately on `null`, then call `admitTrigger` with source `consolidation`, and only then `runConsolidation`. Record-only work does not call the service's `run` and therefore cannot advance its cursor. Add `consolidation` to `BUILTIN_TRIGGER_SOURCES` with default `act`.

In `daemon.ts`, construct the service with `join(paths.home, "state", "consolidation.json")`; its injected run retains the current start/finish logging and `runTemporary("consolidation", ...)` behavior. Update scheduler fixtures and the Notes settings hint to say unchanged material is skipped.

- [ ] **Step 5: Verify scheduler, policy and daemon integration**

Update `tests/scheduler.test.ts` so unchanged notes produce no run and changed notes do. Add `tests/triggers.test.ts` coverage for record-only consolidation. Add a daemon-level assertion that a quiet deadline creates no trace/model call, while a real note runs the existing consolidation profile.

Run: `npm test -- tests/consolidation.test.ts tests/scheduler.test.ts tests/triggers.test.ts tests/daemon.test.ts tests/web-app.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/workspace/consolidation.ts src/scheduler/index.ts src/daemon.ts src/triggers/index.ts src/web/static/settings.js tests/consolidation.test.ts tests/scheduler.test.ts tests/triggers.test.ts tests/daemon.test.ts tests/web-app.test.ts
git commit -m "feat(memory): consolidate only changed daily notes"
```

### Task 4: Persist One Compaction Summary and Memory Digest

**Files:**
- Modify: `src/context/compaction.ts`
- Modify: `src/core/session.ts`
- Modify: `src/workspace/workspace.ts`
- Test: `tests/compaction.test.ts`, `tests/workspace.test.ts`, `tests/trace.test.ts`

**Interfaces:**
- Consumes: Task 2's observed `CompleteFn`; existing absolute `TranscriptCursor`, `renderMessages`, `splitText` and request-budget helpers.
- Produces:
  ```ts
  interface CompactionDigest { summary: string; memory: string }

  interface CompactionRecord {
    kind: "compaction";
    through: number;
    summary: string;
    timestamp: number;
    id?: string;
    memory?: string;
    replacements?: { index: number; content: string }[];
  }

  appendWorkspaceFileOnce(path: string, marker: string, text: string): Promise<void>
  ```
- `ContextCompactor` no longer accepts or uses `streamFn`; it still uses the main model's limits for the projected request and the background model for all digest/summary calls.

- [ ] **Step 1: Rewrite compaction fixtures around dual-output digests**

Replace rescue-agent responses with `CompleteFn` results containing strict JSON such as `{"summary":"主人喜欢香港摘要","memory":"主人喜欢香港"}`. Keep retained tool-result condensation as plain-text summary calls. Update tests so normal compaction makes one leaf digest, never starts a rescue `Agent`, and still emits only the owner-visible reply.

Add explicit assertions that the saved checkpoint has a UUID, summary and memory, and that the dated note contains `<!-- vex-compaction:<same UUID> -->` plus the memory.

- [ ] **Step 2: Add failure, merge and legacy-record tests first**

Cover all of these with focused tests:
- invalid JSON or empty summary -> no checkpoint/note, `onError`, existing throttle;
- abort during leaf or merge -> no new checkpoint/note;
- multiple leaves -> summary-only merge calls and memory concatenated in leaf order without re-extraction;
- an old record without `id`/`memory` -> valid restore, no projection and no backfill model call;
- plain-text rendering and retained tool-result replacement remain unchanged.

Run: `npm test -- tests/compaction.test.ts`
Expected: FAIL against the old separate rescue/summary implementation.

- [ ] **Step 3: Implement leaf digests and summary-only merges**

Delete the rescue `Agent`, `append_memory` tool and `rescuedThrough`. Parse and validate the exact two-field digest from background-model text; allow empty `memory`, never an empty `summary`. Split oversized input with the existing budget logic. Merge only summaries and collect leaf memory in transcript order. Preserve failure throttling and the existing plain-text path used for oversized retained tool results.

Generate a UUID for each new checkpoint. Keep optional-field validation backward compatible in `isCompactionRecord`, then save the checkpoint before projecting its memory. Remove the obsolete `streamFn` plumbing from `ContextCompactor` and `Session` without changing the session's main `streamFn`.

- [ ] **Step 4: Implement idempotent daily-note projection and crash recovery**

Implement `appendWorkspaceFileOnce` using `withFileLock`: create the parent, read an existing file, return when the exact marker is present, otherwise append one trimmed entry. Project nonempty record memory to the checkpoint timestamp's date under the marker `<!-- vex-compaction:${record.id} -->`.

At the start of `transform`, locally project a restored current record when needed. After saving a new checkpoint, project it without redoing the digest. Projection errors call `onError` but do not invalidate the saved summary or activate model-failure throttling.

Add tests for: checkpoint exists/note missing -> reopen projects with zero digest calls; two projections and two concurrent calls -> one entry; legacy record -> no note; checkpoint timestamp rather than recovery date selects the file. Add the helper's lock/idempotency cases to `tests/workspace.test.ts`.

- [ ] **Step 5: Verify compaction, tracing and workspace behavior**

Run: `npm test -- tests/compaction.test.ts tests/workspace.test.ts tests/trace.test.ts tests/session.test.ts`
Expected: PASS. The Task 2 integration test must show every leaf and merge completion with usage; no test may contain the removed `silently rescuing` or `append_memory` rescue protocol.

Update the compaction section of `docs/architecture.md` in the same change to describe the dual-output checkpoint and idempotent projection.

- [ ] **Step 6: Commit**

```bash
git add src/context/compaction.ts src/core/session.ts src/workspace/workspace.ts tests/compaction.test.ts tests/workspace.test.ts tests/trace.test.ts tests/session.test.ts docs/architecture.md
git commit -m "refactor(context): checkpoint summaries and memory together"
```

### Task 5: Tailor Prompts to Run Contracts and Verify the Program

**Files:**
- Modify: `src/sessionFactory.ts`
- Modify: `src/scheduler/index.ts`, `src/persona/outreach.ts`, `src/trace/watchdog.ts`, `src/vault/wiki/service.ts`, `src/workspace/consolidation.ts`, `src/daemon.ts`
- Modify: `docs/architecture.md`, `docs/configuration.md`, `docs/operations.md`
- Test: `tests/daemon.test.ts`, `tests/prompt.test.ts`, `tests/scheduler.test.ts`, `tests/outreach.test.ts`, `tests/watchdog.test.ts`, `tests/wiki-service.test.ts`, `tests/consolidation.test.ts`

**Interfaces:**
- Consumes: existing `SystemPromptBuilder`, resident-file sections and the profiles table.
- Produces: explicit prompt section lists for interactive, Heartbeat, owner task, consolidation, Watchdog and Wiki; no shared catch-all `backgroundPrompt` that injects all resident files.
- Produces for each local detector an optional `onSkip?: (reason: string) => void`; `SchedulerOptions` uses the same callback for Heartbeat. `daemon.ts` supplies each callback with a debug log containing the fixed source name and reason.

- [ ] **Step 1: Write profile-context and freshness tests**

Extend the assembled-daemon tests to assert:
- consolidation has `USER.md` and `MEMORY.md`, but not `SOUL.md` or `Scheduled tasks`;
- Watchdog has none of the resident `SOUL.md`, `USER.md`, `MEMORY.md` or schedule sections, while retaining `memory_search` and `trace_query`;
- Heartbeat and owner tasks keep their current owner context and broad tools;
- Wiki remains compiler-only;
- interactive stable sections, including `Available tools`, precede mood, schedules and `Now`;
- two requests with changed time or schedule state contain the new values.

- [ ] **Step 2: Run the profile tests**

Run: `npm test -- tests/daemon.test.ts tests/prompt.test.ts`
Expected: FAIL on the old shared background prompt and section order.

- [ ] **Step 3: Implement explicit section lists**

Build the profile prompts from named section arrays in `sessionFactory.ts`. Share arrays only where Heartbeat and owner-started tasks truly have the same requirements. Keep run-specific tools and approval gates unchanged. Place stable sections first and dynamic mood/schedule/time sections last; continue rebuilding before every request. Do not add a prompt cache.

Update architecture, configuration and operations documentation for content-gated consolidation, profile-specific prompts, deterministic titles and complete compaction accounting. Keep `backgroundModel`'s current main-model fallback and recommend a deliberately cheaper model in the existing configuration discussion.

- [ ] **Step 4: Make local skips visible without creating run records**

Add the optional `onSkip(reason)` callback to the consolidation, outreach, Watchdog and Wiki detectors and to `SchedulerOptions` for inactive/blank Heartbeat. Use stable reasons already named by the spec: `empty`/`unchanged` for consolidation, `inactive`/`blank` for Heartbeat, `not-available`/`not-due` for outreach, `no-anomalies` for Watchdog, and `not-open`/`backoff`/`not-due`/`no-work` for Wiki. Wire each callback in `daemon.ts` to `log.debug({ source }, "background check found no work")`. Record-only admissions are not local skips and keep using `TriggerLog`.

Add one test per detector proving the reason and absence of a run trace; existing trace fixtures can supply the trace assertion. No new UI or trigger record is added.

- [ ] **Step 5: Run focused tests, then the complete verification**

Run: `npm test -- tests/daemon.test.ts tests/prompt.test.ts tests/scheduler.test.ts tests/outreach.test.ts tests/watchdog.test.ts tests/wiki-service.test.ts tests/consolidation.test.ts tests/web-app.test.ts`
Expected: PASS.

Then run: `npm run lint && npm test && npm run build`
Expected: all commands exit 0; inspect the real output before claiming completion.

- [ ] **Step 6: Commit**

```bash
git add src/sessionFactory.ts src/scheduler/index.ts src/persona/outreach.ts src/trace/watchdog.ts src/vault/wiki/service.ts src/workspace/consolidation.ts src/daemon.ts tests/daemon.test.ts tests/prompt.test.ts tests/scheduler.test.ts tests/outreach.test.ts tests/watchdog.test.ts tests/wiki-service.test.ts tests/consolidation.test.ts tests/web-app.test.ts docs/architecture.md docs/configuration.md docs/operations.md
git commit -m "refactor(context): tailor prompts to run profiles"
```
