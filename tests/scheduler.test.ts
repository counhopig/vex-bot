import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scheduler, type SchedulerHooks, type SchedulerOptions, type WikiWork } from "../src/scheduler/index.js";
import { createScheduleTool } from "../src/tools/schedule.js";

const dirs: string[] = [];
const schedulers: Scheduler[] = [];
afterEach(async () => { await Promise.all(schedulers.splice(0).map(s => s.close())); await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
async function fixture(extra: Partial<SchedulerOptions> = {}, hookOverrides: Partial<SchedulerHooks> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "vex-scheduler-")); dirs.push(dataDir);
  const workspace = join(dataDir, "workspace"); await mkdir(workspace);
  let now = new Date(2026, 9, 3, 12).getTime();
  const hooks: SchedulerHooks = { deliver: vi.fn(async () => {}), targetExists: vi.fn(() => true), consolidationWork: vi.fn(async () => null), runConsolidation: vi.fn(async () => {}), runHeartbeat: vi.fn(async () => null), deliverHeartbeat: vi.fn(async () => {}), checkOutreach: vi.fn(async () => {}), checkWatchdog: vi.fn(async () => {}), wikiWork: vi.fn(async () => null), runWiki: vi.fn(async () => {}), log: vi.fn(), ...hookOverrides };
  const scheduler = new Scheduler({ dataDir, workspace, hooks, now: () => now, heartbeat: { every: "30m", activeHours: ["08:00", "22:00"] }, ...extra }); schedulers.push(scheduler);
  return { scheduler, dataDir, workspace, hooks, time: () => now, advance: (ms: number) => { now += ms; }, flush: async () => { await new Promise(resolve => setImmediate(resolve)); } };
}
describe("scheduler", () => {
  it("fires cron rules at their next deadline and leaves disabled tasks idle", async () => {
    const f = await fixture(); await f.scheduler.start();
    await f.scheduler.create({ name: "cron", prompt: "整点", target: "wechat", schedule: { cron: "1 * * * *" } });
    await f.scheduler.create({ name: "停用", prompt: "不发送", target: "wechat", schedule: { every: "1s" }, enabled: false });
    f.advance(59_000); await f.scheduler.tick(); await f.flush(); expect(f.hooks.deliver).not.toHaveBeenCalled();
    f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(f.hooks.deliver).toHaveBeenCalledTimes(1);
    expect(f.hooks.deliver).toHaveBeenCalledWith("wechat", "[Scheduled task \"cron\"] 整点", "scheduled", expect.any(AbortSignal));
  });
  it("persists unique names and defaults tool targets to the source", async () => {
    const f = await fixture(); await f.scheduler.start();
    await createScheduleTool(f.scheduler, "web-one").execute("id", { action: "create", name: "提醒", prompt: "喝水", schedule: { every: "1m" } });
    expect(f.scheduler.list()[0]?.target).toBe("web-one");
    expect(createScheduleTool(f.scheduler, "web-one").description).toContain("handle with all your tools");
    await expect(f.scheduler.create({ name: "提醒", prompt: "重复", target: "wechat", schedule: { every: "1m" } })).rejects.toThrow("already exists");
    await f.scheduler.close();
    const restored = new Scheduler({ dataDir: f.dataDir, workspace: f.workspace, hooks: f.hooks, now: f.time }); schedulers.push(restored); await restored.start();
    expect(restored.list()).toHaveLength(1);
    expect(await restored.delete("提醒")).toBe(true); expect(restored.list()).toEqual([]);
  });
  it("delivers missed once tasks exactly once and falls back to WeChat", async () => {
    const f = await fixture();
    const dueAt = f.time() - 1000;
    await writeFile(join(f.dataDir, "schedules.json"), JSON.stringify([{ id: "1", name: "一次", prompt: "提醒", target: "deleted", enabled: true, schedule: { once: new Date(dueAt).toISOString() }, nextAt: dueAt }]));
    vi.mocked(f.hooks.targetExists).mockReturnValue(false);
    await f.scheduler.start(); await f.flush();
    expect(f.hooks.deliver).toHaveBeenCalledWith("wechat", "[Missed scheduled task \"一次\", originally due 2026-10-03 11:59] 提醒", "missed", expect.any(AbortSignal));
    expect(f.scheduler.list()[0]?.enabled).toBe(false);
    await f.scheduler.tick(); await f.flush(); expect(f.hooks.deliver).toHaveBeenCalledTimes(1);
  });
  it("updates a task in place: text, rule, target and pause or resume", async () => {
    const f = await fixture(); await f.scheduler.start();
    const task = await f.scheduler.create({ name: "news", prompt: "a", target: "wechat", schedule: { cron: "0 9 * * *" } });
    await f.scheduler.create({ name: "other", prompt: "b", target: "wechat", schedule: { every: "1h" } });
    const edited = await f.scheduler.update(task.id, { prompt: "search news", schedule: { cron: "30 13 * * *" }, target: "web-1" });
    expect(edited).toMatchObject({ id: task.id, name: "news", prompt: "search news", target: "web-1", nextAt: new Date(2026, 9, 3, 13, 30).getTime() });
    expect(f.scheduler.list().find((item) => item.id === task.id)?.prompt).toBe("search news");
    await expect(f.scheduler.update(task.id, { name: "other" })).rejects.toThrow("already exists");
    await expect(f.scheduler.update("missing", { prompt: "x" })).rejects.toThrow("No such scheduled task");
    expect((await f.scheduler.update(task.id, { enabled: false })).enabled).toBe(false);
    f.advance(2 * 3_600_000);
    expect((await f.scheduler.update(task.id, { enabled: true })).nextAt).toBe(new Date(2026, 9, 4, 13, 30).getTime());
    const restored = new Scheduler({ dataDir: f.dataDir, workspace: f.workspace, hooks: f.hooks, now: f.time }); schedulers.push(restored); await restored.start();
    expect(restored.list().find((item) => item.id === task.id)).toMatchObject({ prompt: "search news", enabled: true });
  });

  it("refuses to resume or move a one-time task into the past", async () => {
    const f = await fixture(); await f.scheduler.start();
    const once = await f.scheduler.create({ name: "once", prompt: "x", target: "wechat", schedule: { once: new Date(f.time() + 60_000).toISOString() } });
    await f.scheduler.update(once.id, { enabled: false });
    f.advance(120_000);
    await expect(f.scheduler.update(once.id, { enabled: true })).rejects.toThrow("in the past");
    await expect(f.scheduler.update(once.id, { schedule: { once: new Date(f.time() + 60_000).toISOString() }, enabled: true })).resolves.toMatchObject({ enabled: true });
  });

  it("moves missed recurring tasks to their next time without delivering", async () => {
    const f = await fixture();
    const dueAt = f.time() - 3_600_000;
    await writeFile(join(f.dataDir, "schedules.json"), JSON.stringify([{ id: "1", name: "每日", prompt: "早安", target: "wechat", enabled: true, schedule: { cron: "0 8 * * *" }, nextAt: dueAt }]));
    await f.scheduler.start(); await f.flush();
    expect(f.hooks.deliver).not.toHaveBeenCalled();
    expect(f.scheduler.list()[0]?.nextAt).toBe(new Date(2026, 9, 4, 8).getTime());
  });
  it("rejects one-shot times in the past", async () => {
    const f = await fixture(); await f.scheduler.start();
    await expect(f.scheduler.create({ name: "过期", prompt: "x", target: "wechat", schedule: { once: new Date(f.time() - 1000).toISOString() } })).rejects.toThrow("in the past");
  });
  it("sets a corrupt schedule file aside and starts with no tasks", async () => {
    const f = await fixture();
    await writeFile(join(f.dataDir, "schedules.json"), "not JSON");
    await f.scheduler.start();
    expect(f.scheduler.list()).toEqual([]);
    expect(f.hooks.log).toHaveBeenCalled();
    const kept = (await readdir(f.dataDir)).filter(name => name.startsWith("schedules.json.bad-"));
    expect(kept).toHaveLength(1);
    expect(await readFile(join(f.dataDir, kept[0]!), "utf8")).toBe("not JSON");
  });
  it("skips overlap while a turn is running, then permits the next trigger", async () => {
    const f = await fixture(); let finish!: () => void;
    vi.mocked(f.hooks.deliver).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await f.scheduler.start(); await f.scheduler.create({ name: "循环", prompt: "测试", target: "wechat", schedule: { every: "1s" } });
    f.advance(1000); await f.scheduler.tick(); await f.flush();
    f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(f.hooks.deliver).toHaveBeenCalledTimes(1);
    finish(); await f.flush(); f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(f.hooks.deliver).toHaveBeenCalledTimes(2);
  });
  it("skips blank heartbeats, stays silent without a message and delivers one when reported", async () => {
    const f = await fixture(); await f.scheduler.start();
    const settle = () => Promise.allSettled([...(f.scheduler as any).running.values()]);
    const beat = async () => { f.advance(30 * 60_000); await f.scheduler.tick(); await settle(); };
    await writeFile(join(f.workspace, "HEARTBEAT.md"), " \n"); await beat(); expect(f.hooks.runHeartbeat).not.toHaveBeenCalled();
    await writeFile(join(f.workspace, "HEARTBEAT.md"), "检查今天日程"); await beat();
    expect(f.hooks.runHeartbeat).toHaveBeenCalledTimes(1); expect(f.hooks.deliverHeartbeat).not.toHaveBeenCalled();
    expect(vi.mocked(f.hooks.runHeartbeat).mock.calls[0]?.[0]).toContain("heartbeat_report");
    vi.mocked(f.hooks.runHeartbeat).mockResolvedValue("今天有预约"); await beat();
    expect(f.hooks.deliverHeartbeat).toHaveBeenCalledWith("今天有预约", expect.any(AbortSignal));
    f.advance(10 * 3_600_000); await f.scheduler.tick(); await settle(); expect(f.hooks.runHeartbeat).toHaveBeenCalledTimes(2);
  });

  it("reports inactive and blank heartbeats without starting or recording a run", async () => {
    const inactiveSkip = vi.fn();
    const inactiveAdmit = vi.fn(() => false);
    const inactive = await fixture({ onSkip: inactiveSkip }, { admitTrigger: inactiveAdmit });
    await inactive.scheduler.start();
    inactive.advance(10 * 3_600_000);
    await inactive.scheduler.tick();
    await inactive.flush();

    expect(inactiveSkip).toHaveBeenCalledWith("inactive");
    expect(inactive.hooks.runHeartbeat).not.toHaveBeenCalled();
    expect(inactiveAdmit).not.toHaveBeenCalled();

    const blankSkip = vi.fn();
    const blankAdmit = vi.fn(() => false);
    const blank = await fixture({ onSkip: blankSkip }, { admitTrigger: blankAdmit });
    await blank.scheduler.start();
    const settle = () => Promise.allSettled([...(blank.scheduler as any).running.values()]);
    blank.advance(30 * 60_000);
    await blank.scheduler.tick();
    await settle();
    await writeFile(join(blank.workspace, "HEARTBEAT.md"), " \n");
    blank.advance(30 * 60_000);
    await blank.scheduler.tick();
    await settle();

    expect(blankSkip).toHaveBeenNthCalledWith(1, "blank");
    expect(blankSkip).toHaveBeenNthCalledWith(2, "blank");
    expect(blank.hooks.runHeartbeat).not.toHaveBeenCalled();
    expect(blankAdmit).not.toHaveBeenCalled();
  });

  it("records a heartbeat and a due task instead of running them when their source is set to record only", async () => {
    const admitTrigger = vi.fn(() => false);
    const f = await fixture({}, { admitTrigger }); await f.scheduler.start();
    await writeFile(join(f.workspace, "HEARTBEAT.md"), "检查今天日程");
    await f.scheduler.create({ name: "提醒", prompt: "喝水", target: "wechat", schedule: { every: "1m" } });
    const settle = () => Promise.allSettled([...(f.scheduler as any).running.values()]);
    f.advance(30 * 60_000); await f.scheduler.tick(); await settle();
    expect(admitTrigger).toHaveBeenCalledWith({ source: "heartbeat", title: "Heartbeat check", text: "检查今天日程" });
    expect(admitTrigger).toHaveBeenCalledWith({ source: "scheduled task", title: "Scheduled task \"提醒\"", text: "喝水" });
    expect(f.hooks.runHeartbeat).not.toHaveBeenCalled();
    expect(f.hooks.deliver).not.toHaveBeenCalled();
  });

  it("skips unchanged consolidation material and runs when changed material is offered", async () => {
    const work = { prompt: "Consolidate changed notes", notes: { "memory/2026-10-04.md": "new-hash" } };
    const consolidationWork = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(work);
    const f = await fixture({}, { consolidationWork }); await f.scheduler.start();
    f.advance(15 * 3_600_000); await f.scheduler.tick(); await f.flush();
    expect(consolidationWork).toHaveBeenCalledWith(f.time());
    expect(f.hooks.runConsolidation).not.toHaveBeenCalled();
    f.advance(24 * 3_600_000); await f.scheduler.tick();
    await vi.waitFor(() => expect(f.hooks.runConsolidation).toHaveBeenCalledWith(work, expect.any(AbortSignal)));
    expect(f.hooks.checkOutreach).toHaveBeenCalled();
  });

  it("records detected consolidation instead of running it when its source is record only", async () => {
    const work = { prompt: "Consolidate changed notes", notes: { "memory/2026-10-04.md": "new-hash" } };
    const admitTrigger = vi.fn(() => false);
    const f = await fixture({}, { consolidationWork: vi.fn(async () => work), admitTrigger });
    await f.scheduler.start(); f.advance(15 * 3_600_000); await f.scheduler.tick(); await f.flush();
    expect(admitTrigger).toHaveBeenCalledWith({ source: "consolidation", title: "Daily memory consolidation", text: work.prompt });
    expect(f.hooks.runConsolidation).not.toHaveBeenCalled();
  });
  it("starts the wiki work it is offered without waiting for the cadence", async () => {
    let resolveBootstrap!: () => void;
    const runWiki = vi.fn((_work: WikiWork) => new Promise<void>(resolve => { resolveBootstrap = resolve; }));
    const f = await fixture({ wiki: { every: "6h" } }, { wikiWork: vi.fn(async (_now: number, cadenceDue: boolean) => cadenceDue ? null : "bootstrap" as const), runWiki });
    await f.scheduler.start(); await f.flush();
    expect(runWiki).toHaveBeenCalledTimes(1); expect(runWiki.mock.calls[0]?.[0]).toBe("bootstrap");
    f.advance(60_000); await f.scheduler.tick(); await f.flush(); expect(runWiki).toHaveBeenCalledTimes(1);
    resolveBootstrap(); await f.flush(); await f.flush();
  });
  it("asks for no wiki work when no wiki is configured", async () => {
    const f = await fixture(); await f.scheduler.start(); f.advance(24 * 3_600_000); await f.scheduler.tick(); await f.flush();
    expect(f.hooks.wikiWork).not.toHaveBeenCalled();
  });
  it("reports the wiki cadence on its duration and advances it only when a scheduled run starts", async () => {
    const offered: boolean[] = []; let allow = true;
    const runWiki = vi.fn(async (_work: WikiWork) => {});
    const f = await fixture({ wiki: { every: "6h" } }, { wikiWork: vi.fn(async (_now: number, cadenceDue: boolean) => { offered.push(cadenceDue); return cadenceDue && allow ? "scheduled" as const : null; }), runWiki });
    await f.scheduler.start(); await f.flush(); expect(runWiki).not.toHaveBeenCalled();
    f.advance(6 * 3_600_000 - 1000); await f.scheduler.tick(); await f.flush(); expect(runWiki).not.toHaveBeenCalled();
    allow = false; f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(runWiki).not.toHaveBeenCalled(); expect(offered.at(-1)).toBe(true);
    // A declined cadence is asked about again at the next minute's check, not on every tick.
    allow = true; f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(runWiki).not.toHaveBeenCalled();
    f.advance(59_000); await f.scheduler.tick(); await f.flush(); expect(runWiki).toHaveBeenCalledTimes(1); expect(runWiki.mock.calls[0]?.[0]).toBe("scheduled");
    f.advance(60_000); await f.scheduler.tick(); await f.flush(); expect(runWiki).toHaveBeenCalledTimes(1); expect(offered.at(-1)).toBe(false);
  });
  it("reports the wiki cadence on its cron expression", async () => {
    const runWiki = vi.fn(async () => {});
    const f = await fixture({ wiki: { every: "0 4 * * *" } }, { wikiWork: vi.fn(async (_now: number, cadenceDue: boolean) => cadenceDue ? "scheduled" as const : null), runWiki });
    await f.scheduler.start(); await f.flush(); expect(runWiki).not.toHaveBeenCalled();
    f.advance(16 * 3_600_000 - 1000); await f.scheduler.tick(); await f.flush(); expect(runWiki).not.toHaveBeenCalled();
    f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(runWiki).toHaveBeenCalledTimes(1);
  });
  it("logs a failing wiki run", async () => {
    const f = await fixture({ wiki: { every: "6h" } }, { wikiWork: vi.fn(async (_now: number, cadenceDue: boolean) => cadenceDue ? "scheduled" as const : null), runWiki: vi.fn(async () => { throw new Error("wiki failed"); }) });
    await f.scheduler.start(); f.advance(6 * 3_600_000); await f.scheduler.tick(); await f.flush(); await f.flush();
    expect(f.hooks.log).toHaveBeenCalled();
  });
  it("logs asynchronous failures and aborts pending work on close", async () => {
    const f = await fixture(); await f.scheduler.start();
    vi.mocked(f.hooks.deliver).mockRejectedValueOnce(new Error("模型失败"));
    await f.scheduler.create({ name: "失败", prompt: "测试", target: "wechat", schedule: { every: "1s" } }); f.advance(1000); await f.scheduler.tick(); await f.flush(); expect(f.hooks.log).toHaveBeenCalled();
    vi.mocked(f.hooks.deliver).mockImplementation(async (_target, _prompt, _kind, signal) => { await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })); });
    f.advance(1000); await f.scheduler.tick(); await f.flush(); await f.scheduler.close(); f.advance(1000); await f.scheduler.tick(); expect(f.hooks.deliver).toHaveBeenCalledTimes(2);
  });
  it("checks the watchdog at its cadence only inside the active hours, and never without one", async () => {
    const f = await fixture({ watchdog: { every: "1h" } }); await f.scheduler.start();
    f.advance(3_600_000); await f.scheduler.tick(); await f.flush();
    expect(f.hooks.checkWatchdog).toHaveBeenCalledTimes(1);
    f.advance(10 * 3_600_000); await f.scheduler.tick(); await f.flush();
    expect(f.hooks.checkWatchdog).toHaveBeenCalledTimes(1);
    const off = await fixture(); await off.scheduler.start();
    off.advance(3_600_000); await off.scheduler.tick(); await off.flush();
    expect(off.hooks.checkWatchdog).not.toHaveBeenCalled();
  });
  it("keeps built-in jobs running and waits a minute before retrying when due tasks cannot be saved", async () => {
    const f = await fixture({ outreach: { enabled: true, checkEvery: "1m" } }); await f.scheduler.start();
    await f.scheduler.create({ name: "tick", prompt: "p", target: "wechat", schedule: { every: "1m" } });
    // A directory in place of the file makes every save fail, as a full or read-only disk would.
    const file = join(f.dataDir, "schedules.json");
    await rm(file); await mkdir(file);
    for (let i = 0; i < 3; i++) { f.advance(60_000); await f.scheduler.tick(); await f.flush(); }
    expect(f.hooks.deliver).not.toHaveBeenCalled();
    expect(f.hooks.checkOutreach).toHaveBeenCalledTimes(3);
    const saveErrors = () => vi.mocked(f.hooks.log).mock.calls.filter(([error]) => String(error).includes("could not be saved")).length;
    expect(saveErrors()).toBe(3);
    // Within the minute the due task is not retried.
    f.advance(30_000); await f.scheduler.tick(); await f.flush();
    expect(saveErrors()).toBe(3);
    await rm(file, { recursive: true });
    f.advance(30_000); await f.scheduler.tick(); await f.flush();
    expect(f.hooks.deliver).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
  });
  it("sleeps until the earliest deadline instead of waking every second", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const f = await fixture();
      const ticks = vi.spyOn(f.scheduler, "tick");
      await f.scheduler.start();
      ticks.mockClear();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(ticks).not.toHaveBeenCalled();
      await f.scheduler.create({ name: "soon", prompt: "p", target: "wechat", schedule: { every: "5s" } });
      // The new task re-arms the timer for its own deadline.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ticks).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
