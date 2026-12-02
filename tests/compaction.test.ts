import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextCompactor, estimateTokens, isCompactionRecord, renderMessages, type CompactionRecord } from "../src/context/compaction.js";
import { TranscriptCursor } from "../src/context/cursor.js";
import { Session } from "../src/core/session.js";
import type { CompleteFn } from "../src/providers/models.js";
import { appendJsonl, readJsonl } from "../src/store/jsonl.js";
import { TraceStore } from "../src/trace/store.js";
import { listDailyNotes } from "../src/workspace/workspace.js";
import { createFaux, fauxStreamFn } from "./helpers/faux.js";
import { makeTmpDir, removeTmpDir } from "./helpers/tmp.js";

let dir: string;
beforeEach(async () => { dir = await makeTmpDir(); });
afterEach(async () => { await removeTmpDir(dir); });
const user = (content: string, timestamp = 1) => ({ role: "user" as const, content, timestamp });
const digest = (summary: string, memory = "") => fauxAssistantMessage(JSON.stringify({ summary, memory }));
const isDigestRequest = (context: { systemPrompt?: string }): boolean => !!context.systemPrompt?.includes("strict JSON");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("context compaction", () => {
  it("recovers a legacy disk prefix in bounded batches and restores absolute checkpoints", async () => {
    const path = join(dir, "legacy.jsonl");
    const history = Array.from({ length: 300 }, (_, index) => [user(`legacy question ${index}`), fauxAssistantMessage(`legacy answer ${index}`)]).flat();
    await writeFile(path, history.map((message) => JSON.stringify(message)).join("\n") + "\n");
    const faux = createFaux();
    const complete = vi.fn(async () => digest("Legacy summary including question zero."));
    faux.setResponses([
      (context) => {
        expect(JSON.stringify(context.messages)).toContain("Legacy summary including question zero.");
        expect(JSON.stringify(context.messages)).not.toContain('"content":"legacy question 0"');
        expect(JSON.stringify(context.messages)).toContain("legacy question 299");
        return fauxAssistantMessage("current answer");
      },
      (context) => {
        expect(JSON.stringify(context.messages)).toContain("Legacy summary including question zero.");
        return fauxAssistantMessage("restored answer");
      },
    ]);
    const model = { ...faux.getModel(), contextWindow: 20_000, maxTokens: 512 };
    const opts = {
      key: "wechat", transcriptPath: path, model, tools: [], getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: () => {}, streamFn: fauxStreamFn(faux),
      compaction: { backgroundModel: model, complete, workspace: dir },
    };
    const session = await Session.open(opts);
    expect(complete).not.toHaveBeenCalled();
    session.send("current question");
    await session.whenIdle();
    expect(JSON.stringify(complete.mock.calls[0])).toContain("legacy question 0");
    const records = await readJsonl<unknown>(path);
    const checkpoints = records.filter((record): record is CompactionRecord => Boolean(record && typeof record === "object" && (record as CompactionRecord).kind === "compaction"));
    expect(checkpoints.map((record) => record.through)).toEqual([88, 596]);
    expect(checkpoints.every((record) => record.id && UUID.test(record.id) && record.memory === "")).toBe(true);
    expect((session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages.length).toBe(6);
    await session.dispose();
    const restored = await Session.open(opts);
    const calls = complete.mock.calls.length;
    restored.send("after restart");
    await restored.whenIdle();
    expect(complete).toHaveBeenCalledTimes(calls);
    expect((await restored.historyPage()).items).toHaveLength(100);
    await restored.dispose();
  });

  it("records every leaf and merge usage in the run trace and provider usage transcript", async () => {
    const path = join(dir, "traced-summary.jsonl");
    await appendJsonl(path, user("older request ".repeat(600)));
    await appendJsonl(path, fauxAssistantMessage("older reply"));
    const store = new TraceStore({ dir: join(dir, "traces") });
    await store.open();
    const completionUsage: AssistantMessage["usage"] = {
      input: 11, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 21,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
    };
    const mainUsage: AssistantMessage["usage"] = {
      input: 7, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 13,
      cost: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1, total: 10 },
    };
    const complete = vi.fn(async (_model, context) => ({
      ...(isDigestRequest(context) ? digest("compact summary") : fauxAssistantMessage("compact summary")), usage: completionUsage,
    }));
    const streamFn = (async () => {
      const message = { ...fauxAssistantMessage("visible reply"), usage: mainUsage };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    }) satisfies import("@earendil-works/pi-agent-core").StreamFn;
    const model = { ...createFaux().getModel(), contextWindow: 2000, maxTokens: 100 };
    const backgroundModel = { ...model, contextWindow: 400, maxTokens: 40 };
    const session = await Session.open({
      key: "web:compaction", transcriptPath: path, model, tools: [], streamFn, getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: () => {}, trace: store.scope("web:compaction"),
      compaction: { backgroundModel, complete, workspace: dir, keepTurns: 1, threshold: 0.1 },
    });

    session.send("current request");
    await session.whenIdle();
    await session.dispose();
    await store.flush();

    const completionCount = complete.mock.calls.length;
    expect(completionCount).toBeGreaterThan(2);
    expect(complete.mock.calls.some(([, context]) => !isDigestRequest(context))).toBe(true);
    const runSummary = (await store.list()).runs[0]!;
    const events = await store.read(runSummary.id);
    const directEnds = events.filter((event) => event.type === "llm_end" && event.text?.includes("compact summary"));
    expect(directEnds).toHaveLength(completionCount);
    for (const event of directEnds) {
      expect(event).toMatchObject({ usage: { input: 11, output: 5, cacheRead: 3, cacheWrite: 2 } });
    }
    expect(runSummary).toMatchObject({ llmCalls: completionCount + 1, input: 10 + completionCount * 16, output: 3 + completionCount * 5 });
    const records = await readJsonl<{ type?: string; usage?: AssistantMessage["usage"] }>(path);
    const usageRecords = records.filter((record) => record.type === "provider_usage");
    expect(usageRecords).toHaveLength(1);
    expect(usageRecords[0]?.usage).toEqual({
      input: completionCount * 11, output: completionCount * 5, cacheRead: completionCount * 3, cacheWrite: completionCount * 2, totalTokens: completionCount * 21,
      cost: { input: completionCount, output: completionCount * 2, cacheRead: completionCount * 3, cacheWrite: completionCount * 4, total: completionCount * 10 },
    });
  });

  it("does not checkpoint over an unrecovered prefix when a recovery batch fails", async () => {
    const faux = createFaux();
    const history = Array.from({ length: 512 }, (_, index) => [user(`old ${index}`), fauxAssistantMessage("reply")]).flat();
    const complete = vi.fn(async () => complete.mock.calls.length === 2
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary unavailable" })
      : digest("prefix summary"));
    const saved: CompactionRecord[] = [];
    let now = Date.UTC(2026, 9, 20, 10);
    const model = { ...faux.getModel(), contextWindow: 50_000, maxTokens: 512 };
    const cursor = new TranscriptCursor();
    cursor.advance(1024);
    const compactor = new ContextCompactor({
      model, backgroundModel: model, workspace: dir, getApiKey: () => undefined, complete,
      save: async (record) => { saved.push(record); }, loadHistory: async function* () { yield* history; }, cursor, now: () => new Date(now),
    });
    await compactor.transform([user("current")]);
    expect(saved.map((record) => record.through)).toEqual([512]);
    await compactor.transform([user("current")]);
    expect(complete).toHaveBeenCalledTimes(2);
    now += 5 * 60_000;
    await compactor.transform([user("current")], new AbortController().signal);
    expect(saved.map((record) => record.through)).toEqual([512, 1024]);
  });

  it("persists one digest checkpoint and projects its memory while preserving visible history", async () => {
    const path = join(dir, "session.jsonl");
    const original = "主人喜欢香港".repeat(100);
    const history = [user(original), fauxAssistantMessage("记住了"), user("最近原文"), fauxAssistantMessage("最近回复")];
    for (const message of history) await appendJsonl(path, message);
    const faux = createFaux();
    faux.setResponses([
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("主人喜欢香港摘要");
        expect(JSON.stringify(ctx.messages)).toContain("最近原文");
        expect(JSON.stringify(ctx.messages)).not.toContain(original);
        return fauxAssistantMessage("可见回复");
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("主人喜欢香港摘要");
        return fauxAssistantMessage("恢复回复");
      },
    ]);
    const model = { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 };
    const complete = vi.fn(async () => digest("主人喜欢香港摘要", "主人喜欢香港"));
    const events: unknown[] = [];
    const opts = {
      key: "wechat", transcriptPath: path, model, tools: [], streamFn: fauxStreamFn(faux), getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: (event: unknown) => { events.push(event); },
      compaction: { backgroundModel: model, complete, workspace: dir, keepTurns: 2, threshold: 0.1, now: () => new Date(2026, 9, 3, 12) },
    };
    const session = await Session.open(opts);
    session.send("现在请求");
    await session.whenIdle();
    expect(complete).toHaveBeenCalledOnce();
    expect(session.successfulReply).toBe("可见回复");
    expect(JSON.stringify((session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages)).not.toContain(original);
    expect(JSON.stringify(events)).toContain("可见回复");
    expect(JSON.stringify(events)).not.toContain("主人喜欢香港摘要");
    expect(session.history().items.map((item) => item.kind)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    const records = await readJsonl<CompactionRecord>(path);
    const checkpoint = records.find((record) => record.kind === "compaction")!;
    expect(checkpoint).toMatchObject({ summary: "主人喜欢香港摘要", memory: "主人喜欢香港" });
    expect(checkpoint.id).toMatch(UUID);
    const note = await readFile(join(dir, "memory", "2026-10-03.md"), "utf8");
    expect(note).toContain(`<!-- vex-compaction:${checkpoint.id} -->`);
    expect(note).toContain("主人喜欢香港");
    const visibleHistory = session.history().items;
    await session.dispose();
    const restored = await Session.open({ ...opts, compaction: { ...opts.compaction, threshold: 1 } });
    expect(restored.history().items).toEqual(visibleHistory);
    restored.send("继续");
    await restored.whenIdle();
    expect(complete).toHaveBeenCalledOnce();
    expect(await readFile(join(dir, "memory", "2026-10-03.md"), "utf8")).toBe(note);
    await restored.dispose();
  });

  it("maps condensed tool results to absolute transcript positions after a released prefix and a restart", async () => {
    const path = join(dir, "condensed.jsonl");
    await appendJsonl(path, user("older question"));
    await appendJsonl(path, fauxAssistantMessage("older answer"));
    const raw = "y".repeat(8000);
    const faux = createFaux();
    const contexts: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("fetch", {}, { id: "big" }), { stopReason: "toolUse" }),
      (context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage("fetched"); },
      (context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage("restored"); },
    ]);
    const fetch = {
      name: "fetch", label: "Fetch", description: "Fetch", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text" as const, text: raw }], details: {} }),
    };
    const complete = vi.fn(async (_model, context) => isDigestRequest(context) ? digest("older summary", "older memory") : fauxAssistantMessage("condensed"));
    const model = { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 };
    const opts = {
      key: "wechat", transcriptPath: path, model, tools: [fetch], getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: () => {}, streamFn: fauxStreamFn(faux),
      compaction: { backgroundModel: model, complete, workspace: dir, keepTurns: 1, threshold: 0.1 },
    };
    const session = await Session.open(opts);
    session.send("fetch it");
    await session.whenIdle();
    await session.dispose();
    const records = await readJsonl<CompactionRecord>(path);
    const checkpoint = records.find((record) => record.kind === "compaction");
    expect(checkpoint?.through).toBe(2);
    expect(checkpoint?.replacements).toEqual([{ index: 4, content: "condensed" }]);
    const restored = await Session.open({ ...opts, compaction: { ...opts.compaction, threshold: 1 } });
    restored.send("again");
    await restored.whenIdle();
    await restored.dispose();
    expect(contexts).toHaveLength(2);
    for (const context of contexts) {
      expect(context).toContain("Tool result summary: condensed");
      expect(context).not.toContain(raw);
      expect(context).not.toContain("older question");
    }
  });

  it("does not compact below threshold", async () => {
    const faux = createFaux();
    const complete = vi.fn();
    const compactor = new ContextCompactor({ model: faux.getModel(), backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined, complete, save: vi.fn() });
    const messages = [user("短消息")];
    expect(await compactor.transform(messages)).toEqual(messages);
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", () => fauxAssistantMessage("not JSON")],
    ["an empty summary", () => digest("  ", "memory")],
    ["a missing memory field", () => fauxAssistantMessage('{"summary":"valid"}')],
    ["an extra field", () => fauxAssistantMessage('{"summary":"valid","memory":"","extra":true}')],
  ])("rejects %s without saving or projecting and retains the failure throttle", async (_name, response) => {
    const faux = createFaux();
    const save = vi.fn();
    const onError = vi.fn();
    const messages = [user("x".repeat(1000)), fauxAssistantMessage("a"), user("new")];
    let now = Date.UTC(2026, 9, 20, 10);
    const complete = vi.fn(async () => response());
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, threshold: 0.1,
      backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined, complete, save, keepTurns: 1, onError, now: () => new Date(now),
    });
    const signal = new AbortController().signal;
    expect(await compactor.transform(messages, signal)).toEqual(messages);
    await compactor.transform(messages, signal);
    await compactor.transform(messages, new AbortController().signal);
    expect(complete).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(await listDailyNotes(dir)).toEqual([]);
    now += 5 * 60_000;
    await compactor.transform(messages, new AbortController().signal);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    expect(await listDailyNotes(dir)).toEqual([]);
  });

  it("keeps original context and no checkpoint when the provider fails", async () => {
    const faux = createFaux();
    const save = vi.fn();
    const onError = vi.fn();
    const messages = [user("x".repeat(1000)), fauxAssistantMessage("a"), user("new")];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, threshold: 0.1,
      backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined,
      complete: async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }), save, keepTurns: 1, onError,
    });
    expect(await compactor.transform(messages)).toEqual(messages);
    expect(save).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(await listDailyNotes(dir)).toEqual([]);
  });

  it("aborts during a leaf without saving a checkpoint or note", async () => {
    const faux = createFaux();
    const controller = new AbortController();
    const save = vi.fn();
    const onError = vi.fn();
    const complete = vi.fn(async () => {
      controller.abort();
      return digest("must not persist", "must not persist");
    });
    const messages = [user("重要事实".repeat(500)), fauxAssistantMessage("回复"), user("最新请求")];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir,
      getApiKey: () => undefined, keepTurns: 1, threshold: 0.1, save, complete, onError,
    });
    expect(await compactor.transform(messages, controller.signal)).toEqual(messages);
    expect(complete).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(await listDailyNotes(dir)).toEqual([]);
  });

  it("aborts during a merge without saving a checkpoint or note", async () => {
    const faux = createFaux();
    const controller = new AbortController();
    const save = vi.fn();
    let leaves = 0;
    const complete = vi.fn(async (_model, context) => {
      if (isDigestRequest(context)) return digest(`leaf ${++leaves}`, `memory ${leaves}`);
      controller.abort();
      return fauxAssistantMessage("merged summary");
    });
    const messages = [user("重要事实".repeat(1200)), fauxAssistantMessage("回复"), user("最新请求")];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 },
      backgroundModel: { ...faux.getModel(), contextWindow: 500, maxTokens: 32 }, workspace: dir,
      getApiKey: () => undefined, keepTurns: 1, threshold: 0.1, save, complete,
    });
    expect(await compactor.transform(messages, controller.signal)).toEqual(messages);
    expect(leaves).toBeGreaterThan(1);
    expect(complete.mock.calls.length).toBeGreaterThan(leaves);
    expect(save).not.toHaveBeenCalled();
    expect(await listDailyNotes(dir)).toEqual([]);
  });

  it("merges only leaf summaries and concatenates memory in transcript order", async () => {
    const faux = createFaux();
    const mergeInputs: string[] = [];
    let saved: CompactionRecord | undefined;
    let leaves = 0;
    const complete = vi.fn(async (_model, context) => {
      if (isDigestRequest(context)) return digest(`leaf summary ${++leaves}`, `leaf memory ${leaves}`);
      mergeInputs.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("merged summary");
    });
    const messages = [user("叶事实".repeat(600)), fauxAssistantMessage("回复"), user("最新请求")];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 },
      backgroundModel: { ...faux.getModel(), contextWindow: 500, maxTokens: 32 }, workspace: dir,
      getApiKey: () => undefined, keepTurns: 1, threshold: 0.1, complete,
      save: async (record) => {
        saved = record;
        expect(await listDailyNotes(dir)).toEqual([]);
      },
      now: () => new Date(2026, 9, 6, 12),
    });
    await compactor.transform(messages);
    expect(leaves).toBeGreaterThan(1);
    expect(mergeInputs.length).toBeGreaterThan(0);
    expect(mergeInputs.join("")).not.toContain("leaf memory");
    expect(saved?.summary).toBe("merged summary");
    expect(saved?.memory).toBe(Array.from({ length: leaves }, (_, index) => `leaf memory ${index + 1}`).join("\n"));
    expect(saved?.id).toMatch(UUID);
    const note = await readFile(join(dir, "memory", "2026-10-06.md"), "utf8");
    expect(note).toContain(`<!-- vex-compaction:${saved?.id} -->`);
    for (let index = 1; index <= leaves; index++) {
      expect(note.indexOf(`leaf memory ${index}`)).toBeGreaterThanOrEqual(0);
      if (index > 1) expect(note.indexOf(`leaf memory ${index}`)).toBeGreaterThan(note.indexOf(`leaf memory ${index - 1}`));
    }
  });

  it("restores an old record without projection or a backfill model call", async () => {
    const faux = createFaux();
    const record: CompactionRecord = { kind: "compaction", through: 2, summary: "older", timestamp: 1 };
    const tool = fauxAssistantMessage(fauxToolCall("read", { path: "USER.md" }, { id: "r" }), { stopReason: "toolUse" });
    const messages = [user("old"), fauxAssistantMessage("old reply"), user("new"), tool, { role: "toolResult" as const, toolCallId: "r", toolName: "read", content: [{ type: "text" as const, text: "result" }], isError: false, timestamp: 2 }];
    const complete = vi.fn();
    const compactor = new ContextCompactor({ model: faux.getModel(), backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined, complete, save: vi.fn() }, record);
    const projected = await compactor.transform(messages);
    expect(projected.slice(1)).toEqual(messages.slice(2));
    expect(estimateTokens(projected)).toBeGreaterThan(0);
    expect(complete).not.toHaveBeenCalled();
    expect(await listDailyNotes(dir)).toEqual([]);
    expect(isCompactionRecord(record)).toBe(true);
    expect(isCompactionRecord({ ...record, id: "checkpoint", memory: "fact" })).toBe(true);
    expect(isCompactionRecord({ ...record, id: 42 })).toBe(false);
    expect(isCompactionRecord({ ...record, memory: 42 })).toBe(false);
  });

  it("chunks oversized tool results and smaller background windows without losing first or last facts", async () => {
    const faux = createFaux();
    const model = { ...faux.getModel(), contextWindow: 1800, maxTokens: 32 };
    const backgroundModel = { ...faux.getModel(), contextWindow: 500, maxTokens: 32 };
    const payload = `首部关键事实${"数据".repeat(1800)}尾部关键事实`;
    const messages = [user("旧要求"), fauxAssistantMessage("旧回复"), user("读取数据"), fauxAssistantMessage(fauxToolCall("read", { path: "large.txt" }, { id: "big" }), { stopReason: "toolUse" }), { role: "toolResult" as const, toolCallId: "big", toolName: "read", content: [{ type: "text" as const, text: payload }], isError: false, timestamp: 2 }];
    const inputs: string[] = [];
    let saved: CompactionRecord | undefined;
    const complete: CompleteFn = async (currentModel, context, options) => {
      expect(estimateTokens([{ role: "system", content: context.systemPrompt ?? "", timestamp: 0 }, ...context.messages]) + (options?.maxTokens ?? 0)).toBeLessThan(currentModel.contextWindow);
      inputs.push(JSON.stringify(context.messages));
      return isDigestRequest(context) ? digest("关键事实摘要") : fauxAssistantMessage("关键事实摘要");
    };
    const opts = { model, backgroundModel, workspace: dir, getApiKey: () => undefined, keepTurns: 1, complete, save: async (record: CompactionRecord) => { saved = record; } };
    const projected = await new ContextCompactor(opts).transform(messages);
    expect(inputs.join("")).toContain("首部关键事实");
    expect(inputs.join("")).toContain("尾部关键事实");
    expect(estimateTokens(projected)).toBeLessThan(model.contextWindow * 0.85);
    expect(projected.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "big", content: [{ type: "text", text: "Tool result summary: 关键事实摘要" }] });
    expect(messages.at(-1)?.content).toEqual([{ type: "text", text: payload }]);
    expect(saved?.replacements).toHaveLength(1);
    expect(await new ContextCompactor(opts, saved).transform(messages)).toEqual(projected);
  });

  it("digests only newly replaced messages and keeps the existing summary separate", async () => {
    const faux = createFaux();
    const record: CompactionRecord = { kind: "compaction", through: 2, summary: "既有摘要内容", timestamp: 1 };
    const messages = [user("已处理的旧事实"), fauxAssistantMessage("旧回复"), user("新替换的事实".repeat(100)), fauxAssistantMessage("中间回复"), user("保留的最近原文")];
    const requests: string[] = [];
    const complete = vi.fn(async (_model, context) => {
      requests.push(JSON.stringify(context.messages));
      return digest("新摘要", "新记忆");
    });
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 1000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir,
      getApiKey: () => undefined, complete, save: vi.fn(), keepTurns: 1, threshold: 0.1,
    }, record);
    await compactor.transform(messages);
    expect(complete).toHaveBeenCalledOnce();
    const sent = requests.join("");
    expect(sent).toContain("新替换的事实");
    expect(sent).not.toContain("已处理的旧事实");
    expect(sent).toContain("Existing summary");
    expect(sent).toContain("既有摘要内容");
    expect(sent).not.toContain("保留的最近原文");
    await compactor.transform(messages);
    expect(complete).toHaveBeenCalledOnce();
  });

  it("does not retry a failed provider in the same run or within five minutes", async () => {
    const faux = createFaux();
    const onError = vi.fn();
    const complete = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }));
    const messages = [user("x".repeat(1000)), fauxAssistantMessage("a"), user("new")];
    let now = Date.UTC(2026, 9, 20, 10);
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, threshold: 0.1,
      backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined, complete, save: vi.fn(), keepTurns: 1, onError, now: () => new Date(now),
    });
    const signal = new AbortController().signal;
    await compactor.transform(messages, signal);
    await compactor.transform([...messages, fauxAssistantMessage("b")], signal);
    expect(complete).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    now += 4 * 60_000;
    await compactor.transform(messages, new AbortController().signal);
    expect(complete).toHaveBeenCalledOnce();
    now += 60_000;
    await compactor.transform(messages, new AbortController().signal);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("returns a trimmed projection instead of throwing when over budget after a failure", async () => {
    const faux = createFaux();
    const onError = vi.fn();
    const call = fauxAssistantMessage(fauxToolCall("read", { path: "a" }, { id: "c" }), { stopReason: "toolUse" });
    const result = { role: "toolResult" as const, toolCallId: "c", toolName: "read", content: [{ type: "text" as const, text: "结果" }], isError: false, timestamp: 2 };
    const messages = [user("旧".repeat(900)), fauxAssistantMessage("旧回复".repeat(100)), user("最新"), call, result];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 1000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir,
      getApiKey: () => undefined, complete: async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }), save: vi.fn(), keepTurns: 1, onError,
    });
    const projected = await compactor.transform(messages);
    expect(projected).toEqual(messages.slice(2));
    expect(estimateTokens(projected)).toBeLessThanOrEqual(850);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("rechecks the latest request after a failed digest and makes no main provider call", async () => {
    const path = join(dir, "failed-summary.jsonl");
    await appendJsonl(path, user("older request"));
    await appendJsonl(path, fauxAssistantMessage("older reply"));
    const faux = createFaux();
    let mainCalls = 0;
    const streamFn: import("@earendil-works/pi-agent-core").StreamFn = (model, context, options) => {
      mainCalls++;
      return fauxStreamFn(faux)(model, context, options);
    };
    const complete = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary failed" }));
    const model = { ...faux.getModel(), contextWindow: 1000, maxTokens: 100 };
    const events: unknown[] = [];
    const session = await Session.open({
      key: "web:summary-budget", transcriptPath: path, model, tools: [], streamFn, getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: (event) => events.push(event),
      compaction: { backgroundModel: model, complete, workspace: dir, keepTurns: 1, threshold: 0.1 },
    });
    session.send("x".repeat(3000));
    await session.whenIdle();
    expect(complete).toHaveBeenCalledOnce();
    expect(mainCalls).toBe(0);
    expect(JSON.stringify(events)).toContain("VEX_CONTEXT_BUDGET:");
    await session.dispose();
  });

  it("estimates and summarizes plain text without metadata or image bytes", async () => {
    const faux = createFaux();
    const image = { type: "image" as const, data: "QUJD".repeat(50000), mimeType: "image/png" };
    const toolResult = { role: "toolResult" as const, toolCallId: "c", toolName: "shot", content: [{ type: "text" as const, text: "截图" }, image], isError: false, timestamp: 2 };
    const messages = [user("看图"), fauxAssistantMessage(fauxToolCall("shot", {}, { id: "c" }), { stopReason: "toolUse" }), toolResult];
    expect(estimateTokens(messages)).toBeLessThan(100);
    const complete = vi.fn(async () => fauxAssistantMessage("摘要"));
    const model = { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 };
    const compactor = new ContextCompactor({ model, backgroundModel: model, workspace: dir, getApiKey: () => undefined, complete, save: vi.fn() });
    expect(await compactor.transform(messages)).not.toEqual(messages);
    expect(complete).toHaveBeenCalled();
    const inputs: string[] = [];
    const summarizing = new ContextCompactor({
      model, backgroundModel: model, workspace: dir, getApiKey: () => undefined, keepTurns: 1, threshold: 0.01, save: vi.fn(),
      complete: async (_model, context) => {
        inputs.push(JSON.stringify(context.messages));
        return digest("摘要");
      },
    });
    await summarizing.transform([...messages, user("再看"), fauxAssistantMessage("好")]);
    expect(inputs.join("")).toContain("[image]");
    expect(inputs.join("")).not.toContain("QUJD");
  });

  it("budgets the hard limit from the model output reservation", async () => {
    const faux = createFaux();
    const onError = vi.fn();
    const model = { ...faux.getModel(), contextWindow: 10000, maxTokens: 4000 };
    const compactor = new ContextCompactor({ model, backgroundModel: model, workspace: dir, getApiKey: () => undefined, complete: vi.fn(), save: vi.fn(), threshold: 0.3, onError });
    await compactor.transform([user("字".repeat(6500))]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("labels marked user messages by source and tolerates tool calls without arguments", () => {
    const marked = { ...user("请聊点什么"), vexSource: "proactive chat" };
    const call = fauxAssistantMessage(fauxToolCall("read", {}, { id: "c" }), { stopReason: "toolUse" });
    (call.content[0] as { arguments?: unknown }).arguments = undefined;
    const text = renderMessages([marked, call, user("你好")]);
    expect(text).toContain("proactive chat: 请聊点什么");
    expect(text).toContain("Owner: 你好");
    expect(() => estimateTokens([call])).not.toThrow();
  });

  it("recovers an unprojected checkpoint locally on its checkpoint date exactly once", async () => {
    const faux = createFaux();
    const record: CompactionRecord = {
      kind: "compaction", through: 2, summary: "restored summary", timestamp: new Date(2026, 9, 3, 12).getTime(),
      id: "019a48f5-e56c-4ac1-9e4b-c8f964b138d1", memory: "durable memory",
    };
    const messages = [user("old"), fauxAssistantMessage("old reply"), user("current")];
    const complete = vi.fn();
    const save = vi.fn();
    const opts = {
      model: faux.getModel(), backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined,
      complete, save, now: () => new Date(2026, 9, 5, 12),
    };
    await new ContextCompactor(opts, record).transform(messages);
    await new ContextCompactor(opts, record).transform(messages);
    await Promise.all([
      new ContextCompactor(opts, record).transform(messages),
      new ContextCompactor(opts, record).transform(messages),
    ]);
    const note = await readFile(join(dir, "memory", "2026-10-03.md"), "utf8");
    expect(note.match(/<!-- vex-compaction:019a48f5-e56c-4ac1-9e4b-c8f964b138d1 -->/g)).toHaveLength(1);
    expect(note.match(/durable memory/g)).toHaveLength(1);
    expect(await listDailyNotes(dir)).toEqual(["memory/2026-10-03.md"]);
    expect(complete).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("recovers a second durable checkpoint on reopen without duplicating the projected first", async () => {
    const faux = createFaux();
    const timestamp = new Date(2026, 9, 3, 12).getTime();
    const first: CompactionRecord = {
      kind: "compaction", through: 2, summary: "first summary", timestamp,
      id: "019a48f5-e56c-4ac1-9e4b-c8f964b138d3", memory: "first memory",
    };
    const second: CompactionRecord = {
      kind: "compaction", through: 4, summary: "second summary", timestamp,
      id: "019a48f5-e56c-4ac1-9e4b-c8f964b138d4", memory: "second memory",
    };
    const messages = [user("old"), fauxAssistantMessage("old reply"), user("next"), fauxAssistantMessage("next reply"), user("current")];
    const complete = vi.fn();
    const save = vi.fn();
    const opts = {
      model: faux.getModel(), backgroundModel: faux.getModel(), workspace: dir, getApiKey: () => undefined,
      complete, save, now: () => new Date(2026, 9, 5, 12),
    };
    const notePath = join(dir, "memory", "2026-10-03.md");

    await new ContextCompactor(opts, first).transform(messages);
    expect(await readFile(notePath, "utf8")).toContain("first memory");

    await new ContextCompactor(opts, second).transform(messages);

    const note = await readFile(notePath, "utf8");
    for (const [record, memory] of [[first, "first memory"], [second, "second memory"]] as const) {
      expect(note.match(new RegExp(`vex-compaction:${record.id}`, "g"))).toHaveLength(1);
      expect(note.match(new RegExp(memory, "g"))).toHaveLength(1);
    }
    expect(complete).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("stops multi-batch recovery while the first saved checkpoint cannot be projected", async () => {
    const faux = createFaux();
    const history = Array.from({ length: 512 }, (_, index) => [user(`old ${index}`), fauxAssistantMessage("reply")]).flat();
    await writeFile(join(dir, "memory"), "not a directory");
    const saved: CompactionRecord[] = [];
    const onError = vi.fn();
    let calls = 0;
    const complete = vi.fn(async () => digest(`prefix summary ${++calls}`, `batch memory ${calls}`));
    const model = { ...faux.getModel(), contextWindow: 50_000, maxTokens: 512 };
    const cursor = new TranscriptCursor();
    cursor.advance(1024);
    const compactor = new ContextCompactor({
      model, backgroundModel: model, workspace: dir, getApiKey: () => undefined, complete, onError,
      save: async (record) => { saved.push(record); }, loadHistory: async function* () { yield* history; }, cursor,
      now: () => new Date(2026, 9, 8, 12),
    });

    await compactor.transform([user("current")]);
    expect(saved.map((record) => record.through)).toEqual([512]);
    expect(complete).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(compactor.hasUnsummarizedPrefix).toBe(true);

    await rm(join(dir, "memory"));
    await compactor.transform([user("current")]);
    expect(saved.map((record) => record.through)).toEqual([512, 1024]);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledOnce();
    const note = await readFile(join(dir, "memory", "2026-10-08.md"), "utf8");
    for (const [index, record] of saved.entries()) {
      expect(note.match(new RegExp(`vex-compaction:${record.id}`, "g"))).toHaveLength(1);
      expect(note.match(new RegExp(`batch memory ${index + 1}`, "g"))).toHaveLength(1);
    }
  });

  it("does not create a newer checkpoint while restored memory projection is blocked", async () => {
    const faux = createFaux();
    await writeFile(join(dir, "memory"), "not a directory");
    const restored: CompactionRecord = {
      kind: "compaction", through: 2, summary: "restored summary", timestamp: new Date(2026, 9, 8, 12).getTime(),
      id: "019a48f5-e56c-4ac1-9e4b-c8f964b138d2", memory: "restored memory",
    };
    const messages = [user("old"), fauxAssistantMessage("old reply"), user("新事实".repeat(300)), fauxAssistantMessage("新回复"), user("最新")];
    const saved: CompactionRecord[] = [];
    const complete = vi.fn(async () => digest("new summary", "new memory"));
    const onError = vi.fn();
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir,
      getApiKey: () => undefined, keepTurns: 1, threshold: 0.1, complete, onError,
      save: async (record) => { saved.push(record); }, now: () => new Date(2026, 9, 8, 12),
    }, restored);

    const projected = await compactor.transform(messages);
    expect(JSON.stringify(projected)).toContain("restored summary");
    expect(complete).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
    expect(onError).toHaveBeenCalledOnce();

    await rm(join(dir, "memory"));
    await compactor.transform(messages);
    expect(complete).toHaveBeenCalledOnce();
    expect(saved).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
    const note = await readFile(join(dir, "memory", "2026-10-08.md"), "utf8");
    expect(note.match(/restored memory/g)).toHaveLength(1);
    expect(note.match(/new memory/g)).toHaveLength(1);
    expect(note).toContain(`<!-- vex-compaction:${saved[0]?.id} -->`);
  });

  it("keeps a saved summary after projection failure and retries locally without throttling later digests", async () => {
    const faux = createFaux();
    await writeFile(join(dir, "memory"), "not a directory");
    const saved: CompactionRecord[] = [];
    const onError = vi.fn();
    const complete = vi.fn(async () => digest("new summary", "new memory"));
    const messages = [user("旧事实".repeat(300)), fauxAssistantMessage("旧回复"), user("当前")];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir,
      getApiKey: () => undefined, keepTurns: 1, threshold: 0.1, complete, onError,
      save: async (record) => { saved.push(record); }, now: () => new Date(2026, 9, 7, 12),
    });
    const projected = await compactor.transform(messages);
    expect(JSON.stringify(projected)).toContain("new summary");
    expect(saved).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();

    await rm(join(dir, "memory"));
    const later = [...messages, fauxAssistantMessage("当前回复"), user("后来事实".repeat(300)), fauxAssistantMessage("后来回复"), user("最后")];
    await compactor.transform(later);
    const note = await readFile(join(dir, "memory", "2026-10-07.md"), "utf8");
    expect(note.match(/new memory/g)).toHaveLength(2);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(saved).toHaveLength(2);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("ignores a stale record beyond the history when trimming", async () => {
    const faux = createFaux();
    const record: CompactionRecord = { kind: "compaction", through: 99, summary: "旧摘要", timestamp: 1 };
    const messages = [user("旧".repeat(900)), fauxAssistantMessage("回复"), user("最新")];
    const compactor = new ContextCompactor({
      model: { ...faux.getModel(), contextWindow: 1000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir,
      getApiKey: () => undefined, complete: async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }), save: vi.fn(), keepTurns: 1, threshold: 0.1,
    }, record);
    expect(await compactor.transform(messages)).toEqual(messages.slice(2));
  });
});
