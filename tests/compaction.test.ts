import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextCompactor, estimateTokens, renderMessages, type CompactionRecord } from "../src/context/compaction.js";
import { TranscriptCursor } from "../src/context/cursor.js";
import { Session } from "../src/core/session.js";
import { appendJsonl, readJsonl } from "../src/store/jsonl.js";
import { TraceStore } from "../src/trace/store.js";
import { createFaux, fauxStreamFn } from "./helpers/faux.js";
import { makeTmpDir, removeTmpDir } from "./helpers/tmp.js";

let dir: string;
beforeEach(async () => { dir = await makeTmpDir(); });
afterEach(async () => { await removeTmpDir(dir); });
const user = (content: string, timestamp = 1) => ({ role: "user" as const, content, timestamp });

describe("context compaction", () => {
  it("recovers a legacy disk prefix in bounded batches and restores absolute checkpoints", async () => {
    const path = join(dir, "legacy.jsonl");
    const history = Array.from({ length: 300 }, (_, index) => [user(`legacy question ${index}`), fauxAssistantMessage(`legacy answer ${index}`)]).flat();
    await writeFile(path, history.map((message) => JSON.stringify(message)).join("\n") + "\n");
    const faux = createFaux();
    const rescue = createFaux();
    rescue.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("No additional memory.")));
    const complete = vi.fn(async () => fauxAssistantMessage("Legacy summary including question zero."));
    faux.setResponses([
      (context) => {
        expect(JSON.stringify(context.messages)).toContain("Legacy summary including question zero.");
        expect(JSON.stringify(context.messages)).not.toContain('"content":"legacy question 0"');
        expect(JSON.stringify(context.messages)).toContain("legacy question 299");
        return fauxAssistantMessage("current answer");
      },
      (context) => { expect(JSON.stringify(context.messages)).toContain("Legacy summary including question zero."); return fauxAssistantMessage("restored answer"); },
    ]);
    const model = { ...faux.getModel(), contextWindow: 20_000, maxTokens: 512 };
    const opts = { key: "wechat", transcriptPath: path, model, tools: [], getApiKey: () => undefined, buildSystemPrompt: async () => "SYSTEM", emit: () => {},
      streamFn: ((m, context, options) => getCurrentSystemPrompt(context.messages).includes("silently rescuing") ? fauxStreamFn(rescue)(m, context, options) : fauxStreamFn(faux)(m, context, options)) satisfies import("@earendil-works/pi-agent-core").StreamFn,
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

  it("records direct summary usage in both the run trace and provider usage transcript", async () => {
    const path = join(dir, "traced-summary.jsonl");
    await appendJsonl(path, user("older request ".repeat(100)));
    await appendJsonl(path, fauxAssistantMessage("older reply"));
    const store = new TraceStore({ dir: join(dir, "traces") });
    await store.open();
    const summaryUsage: AssistantMessage["usage"] = {
      input: 11, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 21,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
    };
    const mainUsage: AssistantMessage["usage"] = {
      input: 7, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 13,
      cost: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1, total: 10 },
    };
    const complete = vi.fn(async () => ({ ...fauxAssistantMessage("compact summary"), usage: summaryUsage }));
    const streamFn = (async () => {
      const message = { ...fauxAssistantMessage("visible reply"), usage: mainUsage };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    }) satisfies import("@earendil-works/pi-agent-core").StreamFn;
    const model = { ...createFaux().getModel(), contextWindow: 1000, maxTokens: 100 };
    const session = await Session.open({
      key: "web:compaction", transcriptPath: path, model, tools: [], streamFn, getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: () => {}, trace: store.scope("web:compaction"),
      compaction: { backgroundModel: model, complete, workspace: dir, keepTurns: 1, threshold: 0.1 },
    });

    session.send("current request");
    await session.whenIdle();
    await session.dispose();
    await store.flush();

    expect(complete).toHaveBeenCalledOnce();
    const summary = (await store.list()).runs[0]!;
    const events = await store.read(summary.id);
    const directEnd = events.find((event) => event.type === "llm_end" && event.text === "compact summary");
    expect(directEnd).toMatchObject({ usage: { input: 11, output: 5, cacheRead: 3, cacheWrite: 2 } });
    expect(summary).toMatchObject({ llmCalls: 2, input: 26, output: 8 });
    const records = await readJsonl<{ type?: string; usage?: AssistantMessage["usage"] }>(path);
    const usageRecords = records.filter((record) => record.type === "provider_usage");
    expect(usageRecords).toHaveLength(1);
    expect(usageRecords[0]?.usage).toEqual(summaryUsage);
  });

  it("does not checkpoint over an unrecovered prefix when a recovery batch fails", async () => {
    const faux = createFaux();
    faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("No additional memory.")));
    const history = Array.from({ length: 512 }, (_, index) => [user(`old ${index}`), fauxAssistantMessage("reply")]).flat();
    const complete = vi.fn(async () => complete.mock.calls.length === 2
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary unavailable" }) : fauxAssistantMessage("prefix summary"));
    const saved: CompactionRecord[] = [];
    let now = Date.UTC(2026, 9, 20, 10);
    const model = { ...faux.getModel(), contextWindow: 50_000, maxTokens: 512 };
    const cursor = new TranscriptCursor();
    cursor.advance(1024);
    const compactor = new ContextCompactor({ model, backgroundModel: model, workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete, save: async (record) => { saved.push(record); }, loadHistory: async function* () { yield* history; }, cursor, now: () => new Date(now) });
    await compactor.transform([user("current")]);
    expect(saved.map((record) => record.through)).toEqual([512]);
    await compactor.transform([user("current")]);
    expect(complete).toHaveBeenCalledTimes(2);
    now += 5 * 60_000;
    await compactor.transform([user("current")], new AbortController().signal);
    expect(saved.map((record) => record.through)).toEqual([512, 1024]);
  });

  it("rescues memory silently, summarizes older turns, preserves full UI history and restores the summary", async () => {
    const path = join(dir, "session.jsonl");
    const history = [user("主人喜欢香港".repeat(400)), fauxAssistantMessage("记住了"), user("最近原文"), fauxAssistantMessage("最近回复")];
    for (const message of history) await appendJsonl(path, message);
    const faux = createFaux();
    const rescueFaux = createFaux();
    rescueFaux.setResponses([
      fauxAssistantMessage(fauxToolCall("append_memory", { content: "主人喜欢香港" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("silent rescue complete"),
      ...Array.from({ length: 30 }, () => fauxAssistantMessage("无需更多记忆")),
    ]);
    faux.setResponses([
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("主人喜欢香港摘要");
        expect(JSON.stringify(ctx.messages)).toContain("最近原文");
        expect(JSON.stringify(ctx.messages)).not.toContain("主人喜欢香港".repeat(400));
        return fauxAssistantMessage("可见回复");
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("主人喜欢香港摘要");
        return fauxAssistantMessage("恢复回复");
      },
    ]);
    const model = { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 };
    const complete = vi.fn(async () => fauxAssistantMessage("主人喜欢香港摘要"));
    const events: unknown[] = [];
    const opts = { key: "wechat", transcriptPath: path, model, tools: [], streamFn: ((m, ctx, opts) => getCurrentSystemPrompt(ctx.messages).includes("silently rescuing") ? fauxStreamFn(rescueFaux)(m, ctx, opts) : fauxStreamFn(faux)(m, ctx, opts)) satisfies import("@earendil-works/pi-agent-core").StreamFn, getApiKey: () => undefined,
      buildSystemPrompt: async () => "SYSTEM", emit: (e: unknown) => { events.push(e); },
      compaction: { backgroundModel: model, complete, workspace: dir, keepTurns: 2, now: () => new Date(2026, 9, 3) },
    };
    const session = await Session.open(opts);
    session.send("现在请求");
    await session.whenIdle();
    expect(JSON.stringify((session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages)).not.toContain("主人喜欢香港".repeat(400));
    expect(await readFile(join(dir, "memory", "2026-10-03.md"), "utf8")).toContain("主人喜欢香港");
    expect(JSON.stringify(events)).not.toContain("silent rescue");
    expect(JSON.stringify(events)).not.toContain("append_memory");
    expect(session.history().items.map((i) => i.kind)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    const records = await readJsonl<{ kind?: string }>(path);
    expect(records.filter((r) => r.kind === "compaction")).toHaveLength(1);
    const restored = await Session.open(opts);
    const summaryCalls = complete.mock.calls.length;
    expect(restored.history().items).toEqual(session.history().items);
    restored.send("继续");
    await restored.whenIdle();
    expect(complete).toHaveBeenCalledTimes(summaryCalls);
  });

  it("maps condensed tool results to absolute transcript positions after a released prefix and a restart", async () => {
    const path = join(dir, "condensed.jsonl");
    await appendJsonl(path, user("older question"));
    await appendJsonl(path, fauxAssistantMessage("older answer"));
    const raw = "y".repeat(8000);
    const faux = createFaux();
    const rescue = createFaux();
    rescue.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("No additional memory.")));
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
    const complete = vi.fn(async () => fauxAssistantMessage("condensed"));
    const model = { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 };
    const opts = { key: "wechat", transcriptPath: path, model, tools: [fetch], getApiKey: () => undefined, buildSystemPrompt: async () => "SYSTEM", emit: () => {},
      streamFn: ((m, context, options) => getCurrentSystemPrompt(context.messages).includes("silently rescuing") ? fauxStreamFn(rescue)(m, context, options) : fauxStreamFn(faux)(m, context, options)) satisfies import("@earendil-works/pi-agent-core").StreamFn,
      compaction: { backgroundModel: model, complete, workspace: dir, keepTurns: 1, threshold: 0.1 },
    };
    const session = await Session.open(opts);
    session.send("fetch it");
    await session.whenIdle();
    await session.dispose();
    const records = await readJsonl<{ kind?: string }>(path);
    const checkpoint = records.find((record): record is CompactionRecord => record.kind === "compaction");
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

  it("does not summarize or rescue below threshold", async () => {
    const faux = createFaux();
    const complete = vi.fn();
    const compactor = new ContextCompactor({ model: faux.getModel(), backgroundModel: faux.getModel(), workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete, save: vi.fn() });
    const messages = [user("短消息")];
    expect(await compactor.transform(messages)).toEqual(messages);
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps original context and no summary record when background summary fails", async () => {
    const faux = createFaux();
    faux.setResponses([fauxAssistantMessage("no memory")]);
    const save = vi.fn();
    const onError = vi.fn();
    const messages = [user("x".repeat(1000)), fauxAssistantMessage("a"), user("new")];
    const compactor = new ContextCompactor({ model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, threshold: 0.1, backgroundModel: faux.getModel(), workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete: async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }), save, keepTurns: 1, onError });
    expect(await compactor.transform(messages)).toEqual(messages);
    expect(save).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("aborts a silent rescue promptly without publishing or persisting its output", async () => {
    const path = join(dir, "aborted.jsonl");
    await appendJsonl(path, user("事实".repeat(500)));
    await appendJsonl(path, fauxAssistantMessage("旧回复"));
    const faux = createFaux(10);
    faux.setResponses([fauxAssistantMessage("silent ".repeat(100)), fauxAssistantMessage("never")]);
    const complete = vi.fn();
    const events: unknown[] = [];
    const session = await Session.open({ key: "wechat", transcriptPath: path, model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, tools: [], streamFn: fauxStreamFn(faux), getApiKey: () => undefined, buildSystemPrompt: async () => "SYSTEM", emit: (e) => { events.push(e); }, compaction: { backgroundModel: faux.getModel(), complete, workspace: dir, keepTurns: 1, threshold: 0.1 } });
    session.send("新请求");
    await new Promise((r) => setTimeout(r, 100));
    session.stop();
    await session.whenIdle();
    expect(complete).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain("silent");
    expect(JSON.stringify(await readJsonl(path))).not.toContain("compaction");
  });

  it("preserves tool-call/result pairing in retained turns and restores latest summary", async () => {
    const faux = createFaux();
    const record: CompactionRecord = { kind: "compaction", through: 2, summary: "older", timestamp: 1 };
    const tool = fauxAssistantMessage(fauxToolCall("read", { path: "USER.md" }, { id: "r" }), { stopReason: "toolUse" });
    const messages = [user("old"), fauxAssistantMessage("old reply"), user("new"), tool, { role: "toolResult" as const, toolCallId: "r", toolName: "read", content: [{ type: "text" as const, text: "result" }], isError: false, timestamp: 2 }];
    const compactor = new ContextCompactor({ model: faux.getModel(), backgroundModel: faux.getModel(), workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete: vi.fn(), save: vi.fn() }, record);
    const projected = await compactor.transform(messages);
    expect(projected.slice(1)).toEqual(messages.slice(2));
    expect(estimateTokens(projected)).toBeGreaterThan(0);
  });

  it("chunks oversized tool results and smaller background windows without losing first or last facts", async () => {
    const faux = createFaux();
    faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage("无需记忆")));
    const model = { ...faux.getModel(), contextWindow: 1800, maxTokens: 32 };
    const backgroundModel = { ...faux.getModel(), contextWindow: 500, maxTokens: 32 };
    const payload = `首部关键事实${"数据".repeat(1800)}尾部关键事实`;
    const messages = [user("旧要求"), fauxAssistantMessage("旧回复"), user("读取数据"), fauxAssistantMessage(fauxToolCall("read", { path: "large.txt" }, { id: "big" }), { stopReason: "toolUse" }), { role: "toolResult" as const, toolCallId: "big", toolName: "read", content: [{ type: "text" as const, text: payload }], isError: false, timestamp: 2 }];
    const inputs: string[] = [];
    let saved: CompactionRecord | undefined;
    const opts = {
      model, backgroundModel, workspace: dir, getApiKey: () => undefined, keepTurns: 1,
      streamFn: ((m, ctx, options) => {
        expect(estimateTokens(ctx.messages) + (options?.maxTokens ?? 0)).toBeLessThan(m.contextWindow);
        return fauxStreamFn(faux)(m, ctx, options);
      }) satisfies import("@earendil-works/pi-agent-core").StreamFn,
      complete: (async (m, ctx, options) => {
        expect(estimateTokens([{ role: "system", content: ctx.systemPrompt ?? "", timestamp: 0 }, ...ctx.messages]) + (options?.maxTokens ?? 0)).toBeLessThan(m.contextWindow);
        inputs.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage("关键事实摘要");
      }) satisfies import("../src/providers/models.js").CompleteFn,
      save: async (record: CompactionRecord) => { saved = record; },
    };
    const projected = await new ContextCompactor(opts).transform(messages);
    expect(inputs.join("")).toContain("首部关键事实");
    expect(inputs.join("")).toContain("尾部关键事实");
    expect(estimateTokens(projected)).toBeLessThan(model.contextWindow * 0.85);
    expect(projected.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "big", content: [{ type: "text", text: "Tool result summary: 关键事实摘要" }] });
    expect(messages.at(-1)?.content).toEqual([{ type: "text", text: payload }]);
    expect(saved?.replacements).toHaveLength(1);
    expect(await new ContextCompactor(opts, saved).transform(messages)).toEqual(projected);
  });

  it("does not persist a partial multi-chunk summary after cancellation", async () => {
    const faux = createFaux();
    faux.setResponses(Array.from({ length: 30 }, () => fauxAssistantMessage("无需记忆")));
    const controller = new AbortController();
    const save = vi.fn();
    let calls = 0;
    const messages = [user("重要事实".repeat(500)), fauxAssistantMessage("回复"), user("最新请求")];
    const compactor = new ContextCompactor({ model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, backgroundModel: { ...faux.getModel(), contextWindow: 500, maxTokens: 32 }, workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, keepTurns: 1, save, complete: async () => { if (++calls === 2) controller.abort(); return fauxAssistantMessage("片段摘要"); } });
    expect(await compactor.transform(messages, controller.signal)).toEqual(messages);
    expect(calls).toBe(2);
    expect(save).not.toHaveBeenCalled();
  });

  const rescueSetup = () => {
    const faux = createFaux();
    faux.setResponses(Array.from({ length: 30 }, () => fauxAssistantMessage("无需记忆")));
    const prompts: string[] = [];
    const streamFn: import("@earendil-works/pi-agent-core").StreamFn = (m, ctx, options) => {
      prompts.push(JSON.stringify(ctx.messages));
      return fauxStreamFn(faux)(m, ctx, options);
    };
    return { faux, prompts, streamFn };
  };

  it("rescues only the messages newly replaced by a compaction", async () => {
    const { faux, prompts, streamFn } = rescueSetup();
    const record: CompactionRecord = { kind: "compaction", through: 2, summary: "既有摘要内容", timestamp: 1 };
    const messages = [user("已处理的旧事实"), fauxAssistantMessage("旧回复"), user("新替换的事实".repeat(100)), fauxAssistantMessage("中间回复"), user("保留的最近原文")];
    const complete = vi.fn(async () => fauxAssistantMessage("新摘要"));
    const compactor = new ContextCompactor({ model: { ...faux.getModel(), contextWindow: 1000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir, streamFn, getApiKey: () => undefined, complete, save: vi.fn(), keepTurns: 1, threshold: 0.1 }, record);
    await compactor.transform(messages);
    const sent = prompts.join("");
    expect(sent).toContain("新替换的事实");
    expect(sent).not.toContain("已处理的旧事实");
    expect(sent).not.toContain("既有摘要内容");
    expect(sent).not.toContain("保留的最近原文");
    prompts.length = 0;
    await compactor.transform(messages);
    expect(prompts).toEqual([]);
  });

  it("does not re-run rescue or summary after a failure in the same run or within five minutes", async () => {
    const { faux, prompts, streamFn } = rescueSetup();
    const onError = vi.fn();
    const complete = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }));
    const messages = [user("x".repeat(1000)), fauxAssistantMessage("a"), user("new")];
    let now = Date.UTC(2026, 9, 20, 10);
    const compactor = new ContextCompactor({ model: { ...faux.getModel(), contextWindow: 2000, maxTokens: 32 }, threshold: 0.1, backgroundModel: faux.getModel(), workspace: dir, streamFn, getApiKey: () => undefined, complete, save: vi.fn(), keepTurns: 1, onError, now: () => new Date(now) });
    const signal = new AbortController().signal;
    await compactor.transform(messages, signal);
    const rescues = prompts.length;
    expect(rescues).toBeGreaterThan(0);
    await compactor.transform([...messages, fauxAssistantMessage("b")], signal);
    expect(prompts).toHaveLength(rescues);
    expect(complete).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    now += 4 * 60_000;
    await compactor.transform(messages, new AbortController().signal);
    expect(complete).toHaveBeenCalledOnce();
    now += 60_000;
    await compactor.transform(messages, new AbortController().signal);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(prompts).toHaveLength(rescues);
  });

  it("returns a trimmed projection instead of throwing when over budget after a failure", async () => {
    const faux = createFaux();
    faux.setResponses(Array.from({ length: 30 }, () => fauxAssistantMessage("无需记忆")));
    const onError = vi.fn();
    const call = fauxAssistantMessage(fauxToolCall("read", { path: "a" }, { id: "c" }), { stopReason: "toolUse" });
    const result = { role: "toolResult" as const, toolCallId: "c", toolName: "read", content: [{ type: "text" as const, text: "结果" }], isError: false, timestamp: 2 };
    const messages = [user("旧".repeat(900)), fauxAssistantMessage("旧回复".repeat(100)), user("最新"), call, result];
    const compactor = new ContextCompactor({ model: { ...faux.getModel(), contextWindow: 1000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete: async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }), save: vi.fn(), keepTurns: 1, onError });
    const projected = await compactor.transform(messages);
    expect(projected).toEqual(messages.slice(2));
    expect(estimateTokens(projected)).toBeLessThanOrEqual(850);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("rechecks the latest request after a failed summary and makes no main provider call", async () => {
    const path = join(dir, "failed-summary.jsonl");
    await appendJsonl(path, user("older request"));
    await appendJsonl(path, fauxAssistantMessage("older reply"));
    const faux = createFaux();
    faux.setResponses([fauxAssistantMessage("rescue finished")]);
    let mainCalls = 0;
    const streamFn: import("@earendil-works/pi-agent-core").StreamFn = (model, context, options) => {
      if (!getCurrentSystemPrompt(context.messages).includes("silently rescuing")) mainCalls++;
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
    const compactor = new ContextCompactor({ model, backgroundModel: model, workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete, save: vi.fn() });
    expect(await compactor.transform(messages)).not.toEqual(messages);
    expect(complete).toHaveBeenCalled();
    faux.setResponses(Array.from({ length: 30 }, () => fauxAssistantMessage("无需记忆")));
    const inputs: string[] = [];
    const summarizing = new ContextCompactor({ model, backgroundModel: model, workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, keepTurns: 1, threshold: 0.01, save: vi.fn(),
      complete: async (_m, ctx) => { inputs.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage("摘要"); } });
    await summarizing.transform([...messages, user("再看"), fauxAssistantMessage("好")]);
    expect(inputs.join("")).toContain("[image]");
    expect(inputs.join("")).not.toContain("QUJD");
  });

  it("budgets the hard limit from the model output reservation", async () => {
    const faux = createFaux();
    const onError = vi.fn();
    const model = { ...faux.getModel(), contextWindow: 10000, maxTokens: 4000 };
    const compactor = new ContextCompactor({ model, backgroundModel: model, workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete: vi.fn(), save: vi.fn(), threshold: 0.3, onError });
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

  it("ignores a stale record beyond the history when trimming", async () => {
    const faux = createFaux();
    const record: CompactionRecord = { kind: "compaction", through: 99, summary: "旧摘要", timestamp: 1 };
    const messages = [user("旧".repeat(900)), fauxAssistantMessage("回复"), user("最新")];
    const compactor = new ContextCompactor({ model: { ...faux.getModel(), contextWindow: 1000, maxTokens: 32 }, backgroundModel: faux.getModel(), workspace: dir, streamFn: fauxStreamFn(faux), getApiKey: () => undefined, complete: async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }), save: vi.fn(), keepTurns: 1, threshold: 0.1 }, record);
    expect(await compactor.transform(messages)).toEqual(messages.slice(2));
  });
});
