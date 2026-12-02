import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, type FauxProviderHandle, type FauxResponseStep } from "@earendil-works/pi-ai";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { saveConfigText } from "../src/config/load.js";
import { applySettings, readSettings } from "../src/config/settings.js";
import { EventBus } from "../src/core/events.js";
import { Session } from "../src/core/session.js";
import { SessionManager } from "../src/core/sessionManager.js";
import { WebAuth } from "../src/gateway/auth.js";
import { Gateway, Lockout } from "../src/gateway/server.js";
import { resolvePaths, type VexPaths } from "../src/paths.js";
import { ApprovalManager } from "../src/policy/approvals.js";
import { createToolGate } from "../src/policy/gate.js";
import { ToolPolicy } from "../src/policy/policy.js";
import type { ServerMessage } from "../src/protocol/messages.js";
import { BackgroundTasks } from "../src/tasks/index.js";
import { TriggerLog } from "../src/triggers/index.js";
import { createCoreTools } from "../src/tools/registry.js";
import { TraceStore } from "../src/trace/store.js";
import { TestClient } from "./helpers/client.js";
import { createFaux, fauxStreamFn } from "./helpers/faux.js";
import { makeTmpDir, removeTmpDir } from "./helpers/tmp.js";

const staticDir = fileURLToPath(new URL("../src/web/static/", import.meta.url));

let dir: string;
let paths: VexPaths;
let faux: FauxProviderHandle;
let gateway: Gateway | undefined;
let sessions: SessionManager | undefined;
let traces: TraceStore;
let tasks: BackgroundTasks;
let triggers: TriggerLog;
let clients: TestClient[];

beforeEach(async () => {
  dir = await makeTmpDir();
  paths = resolvePaths(dir);
  clients = [];
});
afterEach(async () => {
  for (const c of clients) c.close();
  await sessions?.shutdown();
  await triggers?.close();
  await gateway?.stop();
  gateway = undefined;
  sessions = undefined;
  await traces?.flush();
  await removeTmpDir(dir);
});

async function start(opts: { token?: string; responses?: FauxResponseStep[] } = {}): Promise<string> {
  faux = createFaux();
  faux.setResponses(opts.responses ?? []);
  const bus = new EventBus();
  const approvals = new ApprovalManager({ onChange: () => bus.emit({ type: "approvals_changed" }) });
  const policy = new ToolPolicy({ workspace: dir, overrides: {} });
  const tools = createCoreTools({ workspace: dir, bashEnvPassthrough: [] });
  traces = new TraceStore({ dir: paths.traces });
  await traces.open();
  triggers = new TriggerLog({ path: join(paths.home, "triggers.jsonl"), recordOnly: ["heartbeat"], onChange: () => bus.emit({ type: "triggers_changed" }) });
  await triggers.open();
  tasks = new BackgroundTasks({
    run: (_task, signal, traced) => new Promise((_resolve, reject) => {
      traced("trace-1");
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
    deliver: async () => {},
    onChange: () => bus.emit({ type: "tasks_changed" }),
  });
  sessions = new SessionManager({
    paths,
    bus,
    openSession: (key, transcriptPath, windowLabel) =>
      Session.open({
        key,
        transcriptPath,
        model: faux.getModel(),
        tools,
        streamFn: fauxStreamFn(faux),
        getApiKey: () => "k",
        buildSystemPrompt: async () => "SYSTEM",
        beforeToolCall: createToolGate({ policy, approvals, sessionKey: key, windowLabel }),
        emit: (event) => bus.emit({ type: "session", sessionKey: key, event }),
        trace: traces.scope(key),
      }),
  });
  await sessions.init();
  gateway = new Gateway({
    host: "127.0.0.1",
    port: 0,
    auth: new WebAuth(opts.token),
    sessions,
    approvals,
    tasks,
    triggers,
    bus,
    config: { read: () => readFile(paths.config, "utf8"), save: (text) => saveConfigText(paths, text) },
    schedules: { list: () => ({ tasks: [], targets: [{ id: "wechat", label: "WeChat" }] }), save: async () => undefined, remove: async () => undefined },
    status: () => ({ model: "faux/model", wechat: "unlinked", persona: { energy: 80, mood: 70, social: 50, resting: false } }),
    settings: {
      read: async () => ({ ...readSettings(await readFile(paths.config, "utf8")), catalog: { providers: ["faux"], models: { faux: ["model"] } } }),
      save: async (patch) => { const next = applySettings(await readFile(paths.config, "utf8"), patch, paths); await saveConfigText(paths, next.text); return { restartRequired: next.restartRequired }; },
    },
    workspace: { read: (name) => readFile(join(paths.home, name), "utf8").catch(() => ""), notes: async () => [], save: (name, text) => writeFile(join(paths.home, name), text, "utf8") },
    traces,
    staticDir,
    log: pino({ level: "silent" }),
  });
  const { port } = await gateway.start();
  return `127.0.0.1:${port}`;
}

async function connect(host: string, options: { cookie?: string; origin?: string; host?: string } = {}): Promise<TestClient> {
  const client = await TestClient.connect(`ws://${host}/ws`, options);
  clients.push(client);
  return client;
}

const isType = <T extends ServerMessage["type"]>(type: T) => (m: ServerMessage): m is Extract<ServerMessage, { type: T }> => m.type === type;

function requestWithHost(host: string, path: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<number> {
  const port = Number(host.slice(host.lastIndexOf(":") + 1));
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      path,
      method: options.method ?? "GET",
      headers: { ...options.headers, host: "evil.example" },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe("Gateway Lockout", () => {
  it("evicts the oldest entry when the lockout map is full", () => {
    const lockout = new Lockout();
    for (let index = 0; index < 1024; index++) lockout.fail(`10.0.${index >> 8}.${index & 255}`);
    expect(lockout.locked("10.0.0.0")).toBe(true);
    lockout.fail("11.0.0.1"); // over capacity: the oldest entry must go
    expect(lockout.locked("11.0.0.1")).toBe(true);
    expect(lockout.locked("10.0.0.0")).toBe(false);
  });

  it("still prunes expired entries on failure", () => {
    vi.useFakeTimers();
    try {
      const lockout = new Lockout();
      lockout.fail("10.1.1.1");
      vi.advanceTimersByTime(1100);
      lockout.fail("10.1.1.2"); // prunes the expired entry, stays small
      expect(lockout.locked("10.1.1.1")).toBe(false);
      expect(lockout.locked("10.1.1.2")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Gateway HTTP", () => {
  it("serves the app without a token", async () => {
    const host = await start();
    const res = await fetch(`http://${host}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Vex</title>");
    expect((await fetch(`http://${host}/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`http://${host}/nope`)).status).toBe(404);
  });

  it("requires loopback Host headers without a token", async () => {
    const host = await start();
    expect(await requestWithHost(host, "/")).toBe(403);
    expect(await requestWithHost(host, "/api/login", {
      method: "POST",
      body: JSON.stringify({ token: "anything" }),
    })).toBe(403);
    await expect(connect(host, { host: "evil.example" })).rejects.toThrow();
    expect((await fetch(`http://${host}/`)).status).toBe(200);
  });

  it("guards pages and the socket with the token", async () => {
    const host = await start({ token: "secret" });
    const redirect = await fetch(`http://${host}/`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/login");
    expect((await fetch(`http://${host}/login`)).status).toBe(200);
    expect((await fetch(`http://${host}/style.css`)).status).toBe(200);
    expect((await fetch(`http://${host}/app.js`)).status).toBe(401);
    // Every browser module is served behind the same session gate as the app itself.
    for (const module of ["/ui.js", "/state.js", "/net.js", "/markdown.js", "/chat.js", "/schedules.js", "/settings.js", "/traces.js"]) {
      expect((await fetch(`http://${host}${module}`)).status).toBe(401);
    }

    const wrong = await fetch(`http://${host}/api/login`, { method: "POST", body: JSON.stringify({ token: "nope" }) });
    expect(wrong.status).toBe(401);
    expect((await fetch(`http://${host}/api/login`, { method: "POST", body: JSON.stringify({ token: "secret" }) })).status).toBe(429);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const right = await fetch(`http://${host}/api/login`, { method: "POST", body: JSON.stringify({ token: "secret" }) });
    expect(right.status).toBe(204);
    const cookie = right.headers.get("set-cookie")!.split(";")[0]!;

    expect((await fetch(`http://${host}/`, { headers: { cookie } })).status).toBe(200);
    expect(await requestWithHost(host, "/", { headers: { cookie } })).toBe(200);
    await expect(connect(host)).rejects.toThrow();
    const client = await connect(host, { cookie, host: "remote.example" });
    await client.waitFor(isType("sessions"));
  });

  it("allows only one failed login attempt during each lockout window", async () => {
    const host = await start({ token: "secret" });
    const attempts = await Promise.all(Array.from({ length: 5 }, () =>
      fetch(`http://${host}/api/login`, { method: "POST", body: JSON.stringify({ token: "wrong" }) }),
    ));
    expect(attempts.map((response) => response.status).sort()).toEqual([401, 429, 429, 429, 429]);
  });

  it("locks out only the address that failed", async () => {
    const host = await start({ token: "secret" });
    const port = Number(host.slice(host.lastIndexOf(":") + 1));
    const login = (token: string, localAddress: string) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, path: "/api/login", method: "POST", localAddress, headers: { host } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ token }));
    });
    expect(await login("wrong", "127.0.0.2")).toBe(401);
    expect(await login("secret", "127.0.0.2")).toBe(429);
    expect(await login("secret", "127.0.0.1")).toBe(204);
  });

  it("rejects cross-origin sockets", async () => {
    const host = await start();
    await expect(connect(host, { origin: "http://evil.example" })).rejects.toThrow();
    const client = await connect(host, { origin: `http://${host}` });
    await client.waitFor(isType("sessions"));
  });

  it("does not crash on a malformed WebSocket upgrade URL", async () => {
    const host = await start();
    const socket = new WebSocket(`ws://${host}//`);
    await new Promise<void>((resolve) => {
      socket.once("error", () => resolve());
      socket.once("close", () => resolve());
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve();
      });
    });
    expect((await fetch(`http://${host}/`)).status).toBe(200);
  });

  it("closes WebSocket clients that exceed the 4 MiB payload limit", async () => {
    const host = await start();
    const client = await connect(host);
    const closed = new Promise<number>((resolve) => client.onceClose(resolve));
    client.sendRaw("x".repeat(4 * 1024 * 1024 + 1));
    expect(await closed).toBe(1009);
  });
});

describe("Gateway chat", () => {
  it("pages older history with stable cursors while new messages arrive", async () => {
    const host = await start();
    const client = await connect(host);
    client.send({ type: "create_session" });
    const created = await client.waitFor(isType("session_created"));
    if (created.type !== "session_created") throw new Error("unreachable");
    const sessionId = created.session.id;
    const session = await sessions!.get(`web:${sessionId}`);
    for (let index = 0; index < 205; index++) await session.injectAssistant(`notice ${index}`);
    client.send({ type: "open", sessionId });
    const first = await client.waitFor((message) => message.type === "history" && message.sessionId === sessionId && message.nextBefore === 105);
    if (first.type !== "history") throw new Error("unreachable");
    expect(first.items).toHaveLength(100);
    await session.injectAssistant("new notice");
    client.send({ type: "open", sessionId, before: 105 });
    const second = await client.waitFor((message) => message.type === "history" && message.before === 105);
    if (second.type !== "history") throw new Error("unreachable");
    expect(second.nextBefore).toBe(5);
    expect(second.items[0]).toMatchObject({ kind: "assistant", text: "notice 5" });
    expect(second.items.at(-1)).toMatchObject({ kind: "assistant", text: "notice 104" });
    client.send({ type: "open", sessionId, before: 5 });
    const last = await client.waitFor((message) => message.type === "history" && message.before === 5);
    if (last.type !== "history") throw new Error("unreachable");
    expect(last.items).toHaveLength(5);
    expect(last.nextBefore).toBeUndefined();
  });

  it("creates a session and streams a conversation", async () => {
    const host = await start({ responses: [fauxAssistantMessage("你好呀")] });
    const client = await connect(host);
    await client.waitFor(isType("sessions"));
    await client.waitFor(isType("approvals"));

    client.send({ type: "create_session" });
    const created = await client.waitFor(isType("session_created"));
    if (created.type !== "session_created") throw new Error("unreachable");
    const sessionId = created.session.id;

    client.send({ type: "open", sessionId });
    await client.waitFor((m) => m.type === "history" && m.sessionId === sessionId && m.items.length === 0 && !m.busy);

    client.send({ type: "send", sessionId, text: "你好" });
    await client.waitFor((m) => m.type === "event" && m.event.kind === "user_message" && m.event.text === "你好");
    await client.waitFor((m) => m.type === "event" && m.event.kind === "text_delta");
    await client.waitFor((m) => m.type === "event" && m.event.kind === "assistant_message" && m.event.text === "你好呀");
    await client.waitFor((m) => m.type === "event" && m.event.kind === "busy" && !m.event.busy);

    const other = await connect(host);
    other.send({ type: "open", sessionId });
    await other.waitFor((m) => m.type === "history" && m.items.map((i) => i.kind).join(",") === "user,assistant");
  });

  it("lists, reads and streams run traces to watching clients", async () => {
    const host = await start({ responses: [fauxAssistantMessage("traced reply"), fauxAssistantMessage("second reply")] });
    const client = await connect(host);
    await client.waitFor(isType("sessions"));
    client.send({ type: "watch_traces", on: true });
    client.send({ type: "create_session" });
    const created = await client.waitFor(isType("session_created"));
    if (created.type !== "session_created") throw new Error("unreachable");
    client.send({ type: "send", sessionId: created.session.id, text: "trace me" });
    const ended = await client.waitFor((m) => m.type === "trace_event" && m.event.type === "run_end");
    if (ended.type !== "trace_event") throw new Error("unreachable");
    expect(ended.summary).toMatchObject({ session: `web:${created.session.id}`, title: "trace me", outcome: "ok", llmCalls: 1 });

    await traces.flush();
    client.send({ type: "list_traces", query: "TRACED REPLY" });
    const listed = await client.waitFor(isType("traces"));
    if (listed.type !== "traces") throw new Error("unreachable");
    expect(listed).toMatchObject({ query: "TRACED REPLY", runs: [expect.objectContaining({ id: ended.summary.id })] });
    client.send({ type: "get_trace", id: ended.summary.id });
    const trace = await client.waitFor(isType("trace"));
    if (trace.type !== "trace") throw new Error("unreachable");
    expect(trace.events.map((event) => event.type)).toEqual(["run_start", "llm_start", "llm_end", "run_end"]);
    client.send({ type: "get_trace", id: "missing" });
    expect(await client.waitFor(isType("error"))).toMatchObject({ message: "No such run" });

    const other = await connect(host);
    await other.waitFor(isType("sessions"));
    client.send({ type: "watch_traces", on: false });
    client.send({ type: "send", sessionId: created.session.id, text: "again" });
    const idle = () => client.messages.filter((m) => m.type === "event" && m.event.kind === "busy" && !m.event.busy).length;
    await vi.waitFor(() => expect(idle()).toBe(2));
    expect((await traces.list()).runs).toHaveLength(2);
    expect(client.messages.filter((m) => m.type === "trace_event" && m.event.type === "run_start")).toHaveLength(1);
  });

  it("routes approvals through the socket", async () => {
    const host = await start({
      responses: [
        fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }, { id: "c1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("跑完了"),
      ],
    });
    const client = await connect(host);
    client.send({ type: "create_session" });
    const created = await client.waitFor(isType("session_created"));
    if (created.type !== "session_created") throw new Error("unreachable");
    client.send({ type: "send", sessionId: created.session.id, text: "跑一下" });

    const asked = await client.waitFor((m) => m.type === "approvals" && m.pending.length === 1);
    if (asked.type !== "approvals") throw new Error("unreachable");
    expect(asked.pending[0]).toMatchObject({ toolName: "bash", summary: "echo hi", detail: "echo hi", windowLabel: 'WebChat conversation "New chat"' });

    client.send({ type: "approve", id: asked.pending[0]!.id, answer: "allow" });
    await client.waitFor((m) => m.type === "event" && m.event.kind === "tool_end" && !m.event.isError);
    await client.waitFor((m) => m.type === "event" && m.event.kind === "assistant_message" && m.event.text === "跑完了");
    expect(client.messages.filter(isType("approvals")).at(-1)?.pending).toEqual([]);
  });

  it("lists recorded triggers and sends new ones as they are recorded", async () => {
    const host = await start();
    const client = await connect(host);
    const initial = await client.waitFor(isType("triggers"));
    if (initial.type !== "triggers") throw new Error("unreachable");
    expect(initial.triggers).toEqual([]);

    expect(triggers.admit({ source: "heartbeat", title: "Heartbeat check", text: "Read HEARTBEAT.md" })).toBe(false);
    const listed = await client.waitFor((m) => m.type === "triggers" && m.triggers.length === 1);
    if (listed.type !== "triggers") throw new Error("unreachable");
    expect(listed.triggers[0]).toMatchObject({ source: "heartbeat", title: "Heartbeat check", text: "Read HEARTBEAT.md" });

    expect(triggers.admit({ source: "proactive chat", title: "Proactive chat", text: "say hi" })).toBe(true);
    expect(client.messages.filter(isType("triggers")).at(-1)?.triggers).toHaveLength(1);
  });

  it("lists running background tasks and stops one on request", async () => {
    const client = await connect(await start());
    const initial = await client.waitFor(isType("tasks"));
    if (initial.type !== "tasks") throw new Error("unreachable");
    expect(initial.tasks).toEqual([]);
    const task = tasks.start({ origin: "wechat", title: "Research", prompt: "find things" });
    const listed = await client.waitFor((m) => m.type === "tasks" && m.tasks.some((item) => item.traceId === "trace-1"));
    if (listed.type !== "tasks") throw new Error("unreachable");
    expect(listed.tasks).toEqual([{ ...task, traceId: "trace-1" }]);
    client.send({ type: "stop_task", id: task.id });
    await vi.waitFor(() => expect(client.messages.filter(isType("tasks")).at(-1)?.tasks).toEqual([]));
  });

  it("reads and saves workspace files and rejects other names", async () => {
    const client = await connect(await start());
    client.send({ type: "save_file", name: "SOUL.md", text: "你是一只猫" });
    await client.waitFor((m) => m.type === "file_saved" && m.name === "SOUL.md" && m.ok);
    client.send({ type: "get_file", name: "SOUL.md" });
    await client.waitFor((m) => m.type === "file" && m.name === "SOUL.md" && m.text === "你是一只猫");
    client.send({ type: "get_file", name: "../config.yaml" } as never);
    client.send({ type: "get_file", name: "MEMORY.md" });
    await client.waitFor((m) => m.type === "file" && m.name === "MEMORY.md");
    expect(client.messages.filter((m) => m.type === "file").map((m) => m.name)).toEqual(["SOUL.md", "MEMORY.md"]);
  });

  it("reports status and edits settings without losing other keys or exposing secrets", async () => {
    const host = await start();
    await writeFile(paths.config, "# my notes\nmodel: { provider: deepseek, id: deepseek-v4-pro }\nproviders:\n  deepseek: { apiKey: sk-secret }\ntools:\n  policy: { bash: ask }\n", "utf8");
    const client = await connect(host);
    client.send({ type: "get_status" });
    expect(await client.waitFor((m) => m.type === "status")).toMatchObject({ status: { model: "faux/model", wechat: "unlinked" } });
    client.send({ type: "get_settings" });
    const view = await client.waitFor((m) => m.type === "settings") as Extract<ServerMessage, { type: "settings" }>;
    expect(view.values["model.provider"]).toBe("deepseek");
    expect(view.secrets).toEqual(["providers.deepseek.apiKey"]);
    expect(JSON.stringify(view)).not.toContain("sk-secret");
    client.send({ type: "save_settings", set: { "model.id": "deepseek-flash", "stt.baseUrl": "https://stt.example/v1", "stt.model": "whisper-1" } });
    expect(await client.waitFor((m) => m.type === "settings_saved")).toMatchObject({ ok: true, restartRequired: true });
    const saved = await readFile(paths.config, "utf8");
    expect(saved).toContain("# my notes");
    expect(saved).toContain("deepseek-flash");
    expect(saved).toContain("sk-secret");
    expect(saved).toContain("policy: { bash: ask }");
    client.send({ type: "save_settings", set: { "stt.language": "zh" } });
    expect(await client.waitFor((m) => m.type === "settings_saved" && m.ok && m.restartRequired === false)).toBeTruthy();
    client.send({ type: "save_settings", set: { "web.token": "x" } });
    expect(await client.waitFor((m) => m.type === "settings_saved" && !m.ok)).toMatchObject({ error: expect.stringContaining("web.token") });
  });

  it("reads and validates the config", async () => {
    const host = await start();
    await writeFile(paths.config, "model: { provider: deepseek, id: deepseek-v4-pro }\n", "utf8");
    const client = await connect(host);
    client.send({ type: "get_config" });
    await client.waitFor((m) => m.type === "config" && m.text.includes("deepseek-v4-pro"));

    client.send({ type: "save_config", text: "model: 1\n" });
    await client.waitFor((m) => m.type === "config_saved" && !m.ok && /failed validation/.test(m.error ?? ""));

    client.send({ type: "save_config", text: "model: { provider: deepseek, id: deepseek-flash }\n" });
    await client.waitFor((m) => m.type === "config_saved" && m.ok);
    expect(await readFile(paths.config, "utf8")).toContain("deepseek-flash");
  });

  it("reports bad requests", async () => {
    const host = await start();
    const client = await connect(host);
    client.send({ type: "open", sessionId: "missing" });
    await client.waitFor((m) => m.type === "error" && m.message.includes("No such conversation"));
  });
});
