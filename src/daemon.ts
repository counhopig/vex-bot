import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runWeChat, type WeChatRuntime } from "./channels/wechat/setup.js";
import { ConfigError } from "./config/load.js";
import { readReloadError } from "./config/reload.js";
import { configuredSecrets } from "./config/secrets.js";
import type { VaultConfig, VexConfig } from "./config/schema.js";
import { EventBus } from "./core/events.js";
import type { Session } from "./core/session.js";
import { SessionManager } from "./core/sessionManager.js";
import { DEVICE_SESSION_KEY, scheduleTargetKey, WECHAT_SESSION_KEY, webSessionKey } from "./core/sessionKey.js";
import { DeviceChannel } from "./channels/device/channel.js";
import { createOwnerDelivery } from "./core/delivery.js";
import { isLoopback, WebAuth } from "./gateway/auth.js";
import { Gateway } from "./gateway/server.js";
import type { Logger } from "./logger.js";
import type { VexPaths } from "./paths.js";
import { MemoryIndex } from "./index/memory.js";
import { createMemorySearchTool } from "./index/tool.js";
import { ApprovalManager } from "./policy/approvals.js";
import { ToolPolicy } from "./policy/policy.js";
import { createModelRegistry, type ModelRegistry } from "./providers/models.js";
import type { LinkClassifier } from "./links/intent.js";
import { maxUserPromptBytes } from "./context/budget.js";
import { createCoreTools } from "./tools/registry.js";
import { prepareSandbox } from "./tools/sandbox.js";
import { ensureWorkspace, listDailyNotes, readWorkspaceFile, residentLimitWarning, saveWorkspaceFile } from "./workspace/workspace.js";
import { createConsolidation } from "./workspace/consolidation.js";
import { Vault } from "./vault/notes.js";
import { createVaultTools } from "./vault/tools.js";
import { Wiki, type WikiRunContext } from "./vault/wiki/service.js";
import type { GitRunner } from "./vault/wiki/git.js";
import { unresolvedWikiWrites } from "./vault/wiki/tools.js";
import { Persona } from "./persona/index.js";
import { createOutreachCheck } from "./persona/outreach.js";
import { createConfigEditor } from "./config/editor.js";
import { duration, Scheduler, SCHEDULER_DEFAULTS } from "./scheduler/index.js";
import { BACKGROUND_TASK_SOURCE, BackgroundTasks } from "./tasks/index.js";
import { TriggerLog } from "./triggers/index.js";
import { createTraceQueryTool } from "./tools/traceQuery.js";
import { createWatchdog, DEFAULT_WATCHDOG_EVERY } from "./trace/watchdog.js";
import { createFeelTool } from "./tools/feel.js";
import { createWebFetchTool, createWebSearchTool, type PageRequest } from "./tools/web.js";
import { McpBridge } from "./tools/mcp.js";
import { builtinSkillsDirectory } from "./skills/index.js";
import { readOriginalSource, readPlatformOriginalSource } from "./links/source.js";
import type { OriginalSource } from "./links/types.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { TraceStore } from "./trace/store.js";
import { createSessionFactory, TEMPORARY_WINDOW_LABELS } from "./sessionFactory.js";
import { ShutdownPlan } from "./shutdown.js";

export interface DaemonOptions {
  paths: VexPaths;
  config: VexConfig;
  log: Logger;
  models?: ModelRegistry;
  staticDir?: string;
  /** Restarts the process in place so saved settings take effect; absent where that is unsupported. */
  restart?: () => Promise<void>;
  /** Git transport override for isolated local repository integration tests. */
  wikiGitRunner?: GitRunner;
  /** Source reader override for isolated Wiki integrations. */
  wikiSourceResolver?: (url: string, signal: AbortSignal) => Promise<OriginalSource>;
  /** Link classifier override for isolated link-action integration tests. */
  linkClassifier?: LinkClassifier;
  /** Public page request override for isolated WebChat and Wiki integration tests. */
  webPageRequest?: PageRequest;
}

export interface Daemon {
  url: string;
  port: number;
  stop(): Promise<void>;
}

const DEFAULT_STATIC_DIR = fileURLToPath(new URL("./web/static/", import.meta.url));

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const { paths, config, log } = opts;
  if (!isLoopback(config.web.host) && !config.web.token) {
    throw new ConfigError("web.token is required when web.host is not a loopback address");
  }
  await ensureWorkspace(config.workspace);
  const deviceToken = config.device?.token;

  const models = opts.models ?? createModelRegistry(config.providers);
  const model = models.resolve(config.model);
  const backgroundModel = models.resolve(config.backgroundModel);
  const getApiKey = (provider: string) => models.getApiKey(provider);
  const secrets = () => {
    const modelKey = getApiKey(model.provider);
    return modelKey ? [...configuredSecrets(config), modelKey] : configuredSecrets(config);
  };

  const bus = new EventBus((err) => log.error({ err }, "event listener failed"));
  const approvals = new ApprovalManager({
    everyCall: WIKI_PUBLISHING_TOOLS,
    onChange: () => bus.emit({ type: "approvals_changed" }),
    workspace: config.workspace,
    onEvent: (event) => (event.type === "denied" ? log.warn : log.info).call(log, { tool: event.toolName, window: event.windowLabel, reason: event.reason }, `approval ${event.type}`),
  });
  const memoryIndex = await MemoryIndex.open({ databasePath: join(paths.home, "index.sqlite"), workspace: config.workspace, sessions: paths.sessions, onWarning: (message) => log.warn(message) });
  const shutdown = new ShutdownPlan(log);
  shutdown.add("approvals", () => approvals.dispose());
  shutdown.add("memory index", () => memoryIndex.close());
  try {
    const traces = new TraceStore({ dir: paths.traces, secrets, onWarning: (message) => log.warn(message) });
    await traces.open();
    shutdown.add("traces", () => traces.flush());
    // Work from a source set to record only is written here instead of run; nothing else reads it.
    const triggers = new TriggerLog({
      path: join(paths.home, "triggers.jsonl"),
      recordOnly: config.triggers?.recordOnly ?? [],
      allow: config.triggers?.allow ?? [],
      onChange: () => bus.emit({ type: "triggers_changed" }),
      onRecord: (record) => log.info({ source: record.source, title: record.title }, "trigger recorded instead of run"),
      onWarning: (message) => log.warn(message),
    });
    await triggers.open();
    shutdown.add("triggers", () => triggers.close());
    const persona = await Persona.open({ path: join(paths.home, "state", "mood.json"), sleep: config.persona?.sleep,
      outreach: config.persona?.outreach, warn: (message) => log.warn(message) });
    shutdown.add("persona", () => persona.save());
    let scheduler: Scheduler;
    let tasks: BackgroundTasks;
    let wechatRuntime: WeChatRuntime | undefined;
    let wechatInbound = 0;
    const live = new Map<Session, () => AgentTool<any>[]>();
    const mcp = new McpBridge(config.mcpServers ?? {}, {
      onToolsChanged: () => { for (const [session, getTools] of live) session.setTools(getTools()); },
      onError: (server, err) => log.warn({ server, err }, "MCP connection failed"),
      onConnected: (server, tools) => log.info({ server, tools }, "MCP server connected"),
    });
    shutdown.add("MCP", () => mcp.close());
    await mcp.start();
    // The vault and its wiki share one clone: with the wiki on, vault reads go through the wiki's copy.
    const wikiConfig = config.vault?.url ? config.vault.wiki : undefined;
    const wiki: Wiki | undefined = wikiConfig ? new Wiki({
      home: paths.home,
      vault: config.vault as VaultConfig & { url: string },
      branch: config.vault?.branch,
      maxNotesPerRun: wikiConfig.maxNotesPerRun,
      notifyEnabled: wikiConfig.notify,
      notify: (text) => ownerDelivery.notify(text),
      runAgent: (prompt, context, signal) => runTemporary("wiki", prompt, signal, (session) => wikiReply(session, context), { wikiContext: context }),
      sourceSegmentBudget: async (prefix, context) => {
        const tools = wikiTools(context);
        const systemPrompt = await wikiPrompt(() => tools.map((tool) => tool.name)).build({ windowLabel: TEMPORARY_WINDOW_LABELS.wiki, now: new Date() });
        return maxUserPromptBytes(backgroundModel, systemPrompt, tools, prefix);
      },
      ...(opts.wikiGitRunner ? { run: opts.wikiGitRunner } : {}),
      onSkip: (reason) => log.debug({ source: "wiki", reason }, "background check found no work"),
      onWarning: (message) => log.warn(message),
    }) : undefined;
    // The wiki's clone is written only through the wiki's own tools, never by general file tools.
    const policy = new ToolPolicy({ workspace: config.workspace, overrides: config.toolPolicy, protectedRoots: wiki ? [wiki.root] : [], readableRoots: [builtinSkillsDirectory()] });
    const vault = config.vault ? new Vault({ home: paths.home, config: config.vault, ...(wiki ? { copy: wiki.notesCopy } : {}), onWarning: (message) => log.warn(message) }) : undefined;
    const linkReading = (signal: AbortSignal, request?: PageRequest) => ({
      signal,
      ...(request ? { request } : {}),
      sessdata: config.links?.bilibili?.sessdata || process.env.BILIBILI_SESSDATA,
      ...(config.stt ? { stt: config.stt } : {}),
    });
    const wikiSourceResolver = opts.wikiSourceResolver ?? ((url: string, signal: AbortSignal) => readOriginalSource(url, linkReading(signal)));
    const sandbox = config.sandbox && await prepareSandbox({ workspace: config.workspace, home: paths.home, config: paths.config }, config.sandbox);
    if (sandbox?.ok) log.info({ abi: sandbox.abi }, "bash commands run in the Landlock sandbox");
    else if (sandbox) log.error({ reason: sandbox.reason }, "the bash sandbox is on but unavailable; bash will refuse commands");
    const commonTools = [...createCoreTools({ workspace: config.workspace, bashEnvPassthrough: config.bashEnvPassthrough, configPath: paths.config, ...(sandbox ? { sandbox } : {}) }),
      createMemorySearchTool(memoryIndex), createFeelTool(persona), createWebFetchTool({
        ...(opts.webPageRequest ? { request: opts.webPageRequest } : {}),
        sourceResolver: (url, signal, request) => readPlatformOriginalSource(url, linkReading(signal, request)),
      }), createWebSearchTool(config.webSearch), createTraceQueryTool(traces),
      ...(vault ? createVaultTools(vault) : [])];
    const { openSession, runTemporary, runHeartbeat, runWatchdog, runTask, wikiTools, wikiPrompt } = createSessionFactory({
      paths, config, log, models, model, backgroundModel, getApiKey, secrets, bus, approvals, policy, memoryIndex, traces, persona, mcp, commonTools, vault, wiki, wikiSourceResolver,
      scheduler: () => scheduler, tasks: () => tasks, live,
      ...(opts.linkClassifier ? { linkClassifier: opts.linkClassifier } : {}),
      onOwnerMessage: (key) => { if (key === WECHAT_SESSION_KEY) wechatInbound++; },
    });
    const sessions = new SessionManager({
      paths,
      bus,
      openSession,
      onError: (err) => log.warn({ err }, "session manager task failed"),
      // A WebChat session waiting for the owner's approval stays open until the answer arrives.
      retain: (key) => approvals.pending().some((request) => request.sessionKey === key),
      onDeleted: (key) => approvals.forgetSession(key),
      ...(deviceToken ? { deviceLabel: config.device!.label } : {}),
    });
    await sessions.init();
    shutdown.add("sessions", () => sessions.shutdown());
    // The one delivery path to the owner's WeChat conversation: queued notices and idle-time injections.
    const ownerDelivery = createOwnerDelivery({ wechatSession: () => sessions.get(WECHAT_SESSION_KEY) });
    tasks = new BackgroundTasks({
      run: async (task, signal, traced) => {
        log.info({ task: task.id, origin: task.origin }, "background task started");
        const reply = await runTask(task, signal, traced);
        log.info({ task: task.id, ms: Date.now() - task.startedAt, chars: reply.length }, "background task finished");
        return reply;
      },
      deliver: async (origin, text) => { (await sessions.get(origin)).send(text, BACKGROUND_TASK_SOURCE); },
      onError: (err, task) => log.warn({ err, task: task.id, origin: task.origin }, "background task failed"),
      onChange: () => bus.emit({ type: "tasks_changed" }),
    });
    shutdown.add("tasks", () => tasks.close());
    const device = deviceToken ? new DeviceChannel({ sessions, approvals, bus, log }) : undefined;
    if (device) {
      device.start();
      shutdown.add("device", () => device.stop());
    }

    if (wiki) shutdown.add("wiki", () => wiki.close());
    const watchdogEvery = config.watchdog?.every ?? DEFAULT_WATCHDOG_EVERY;
    const checkWatchdog = createWatchdog({
      traces,
      everyMs: duration(watchdogEvery),
      run: async (prompt, signal) => {
        log.info({ kind: "watchdog" }, "background run started");
        const message = await runWatchdog(prompt, signal);
        log.info({ kind: "watchdog", notify: message !== null }, "background run finished");
        return message;
      },
      deliver: async (text, signal) => { signal.throwIfAborted(); log.info({ chars: text.length }, "watchdog reported to the owner"); await ownerDelivery.inject(text, signal); },
      admit: (request) => triggers.admit(request),
      onSkip: (reason) => log.debug({ source: "watchdog", reason }, "background check found no work"),
    });
    const consolidation = createConsolidation({
      workspace: config.workspace,
      statePath: join(paths.home, "state", "consolidation.json"),
      run: async (text, signal) => {
        signal.throwIfAborted();
        const startedAt = Date.now();
        log.info({ kind: "consolidation" }, "background run started");
        const reply = await runTemporary("consolidation", text, signal, (session) => {
          if (!session.successfulReply) throw new Error("The background task did not finish");
          return session.successfulReply;
        });
        log.info({ kind: "consolidation", ms: Date.now() - startedAt, chars: reply.length }, "background run finished");
        return reply;
      },
      onSkip: (reason) => log.debug({ source: "consolidation", reason }, "background check found no work"),
    });
    scheduler = new Scheduler({ dataDir: paths.home, workspace: config.workspace,
      heartbeat: { every: config.heartbeat?.every ?? SCHEDULER_DEFAULTS.heartbeatEvery, activeHours: config.heartbeat?.activeHours ?? SCHEDULER_DEFAULTS.activeHours },
      memory: { consolidateAt: config.memory?.consolidateAt ?? SCHEDULER_DEFAULTS.consolidateAt },
      outreach: { enabled: config.persona?.outreach?.enabled ?? true, checkEvery: config.persona?.outreach?.checkEvery ?? SCHEDULER_DEFAULTS.outreachEvery },
      ...(config.watchdog?.enabled === false ? {} : { watchdog: { every: watchdogEvery } }),
      ...(wikiConfig ? { wiki: { every: wikiConfig.every } } : {}),
      onSkip: (reason) => log.debug({ source: "heartbeat", reason }, "background check found no work"),
      hooks: {
        checkWatchdog,
        log: (err) => log.warn({ err }, "scheduled task failed"),
        targetExists: (target) => (target === DEVICE_SESSION_KEY && !!device) || sessions.listWeb().some((meta) => webSessionKey(meta.id) === scheduleTargetKey(target)),
        deliver: async (target, text, kind, signal) => {
          log.info({ target, kind }, "scheduled message");
          signal.throwIfAborted();
          await (await sessions.get(scheduleTargetKey(target))).runToIdle(text, kind === "missed" ? "missed scheduled task" : "scheduled task", signal);
        },
        consolidationWork: (now) => consolidation.due(now),
        runConsolidation: (work, signal) => consolidation.run(work, signal),
        runHeartbeat: async (prompt, signal) => {
          log.info({ kind: "heartbeat" }, "background run started");
          const message = await runHeartbeat(prompt, signal);
          log.info({ kind: "heartbeat", notify: message !== null }, "background run finished");
          return message;
        },
        deliverHeartbeat: async (text, signal) => { signal.throwIfAborted(); log.info({ chars: text.length }, "heartbeat reported to the owner"); await ownerDelivery.inject(text, signal); },
        checkOutreach: createOutreachCheck({ persona, log, wechat: () => wechatRuntime?.channel, session: () => sessions.get(WECHAT_SESSION_KEY), inbound: () => wechatInbound, admit: (request) => triggers.admit(request),
          onSkip: (reason) => log.debug({ source: "proactive chat", reason }, "background check found no work") }),
        wikiWork: async (now, cadenceDue) => wiki ? wiki.dueWork(now, cadenceDue) : null,
        runWiki: async (work, signal) => {
          if (!triggers.admit({ source: "wiki", title: work === "bootstrap" ? "Wiki bootstrap" : "Scheduled wiki run", text: "Compile the notes written since the last run into the wiki." })) return;
          await wiki?.run({ kind: work }, signal);
        },
        admitTrigger: (request) => triggers.admit(request),
      },
    });
    shutdown.add("scheduler", () => scheduler.close());

    const editor = createConfigEditor({ paths, config, log, ...(opts.models ? { models: opts.models } : {}), ...(opts.restart ? { restart: opts.restart } : {}),
      busy: () => [...live.keys()].some((session) => session.busy) });

    const gateway = new Gateway({
      host: config.web.host,
      port: config.web.port,
      auth: new WebAuth(config.web.token),
      sessions,
      approvals,
      tasks,
      triggers,
      bus,
      config: editor.config,
      schedules: {
        list: () => ({
          tasks: scheduler.list(),
          targets: [{ id: WECHAT_SESSION_KEY, label: "WeChat" }, ...(device ? [{ id: DEVICE_SESSION_KEY, label: config.device!.label }] : []),
            ...sessions.listWeb().map((meta) => ({ id: meta.id, label: meta.title }))],
        }),
        save: async ({ id, ...input }) => {
          const saved = id ? await scheduler.update(id, input) : await scheduler.create(input);
          log.info({ name: saved.name, enabled: saved.enabled }, id ? "scheduled task updated" : "scheduled task created");
          return saved;
        },
        remove: async (id) => {
          if (!await scheduler.delete(id)) throw new Error("No such scheduled task");
          log.info({ id }, "scheduled task deleted");
        },
      },
      status: async () => {
        const mood = persona.snapshot();
        const channel = wechatRuntime?.channel;
        return {
          model: `${model.provider}/${model.id}`,
          wechat: !config.wechat.enabled ? "disabled" : !channel ? "unlinked" : channel.expired ? "expired" : channel.available ? "connected" : "connecting",
          persona: { energy: Math.round(mood.energy), mood: Math.round(mood.mood), social: Math.round(mood.social), resting: persona.isResting() },
          reloadError: await readReloadError(paths),
        };
      },
      settings: editor.settings,
      workspace: { read: (name) => readWorkspaceFile(config.workspace, name), notes: () => listDailyNotes(config.workspace), save: async (name, text, base) => { await saveWorkspaceFile(config.workspace, name, text, base); return { warning: residentLimitWarning(name, text) }; } },
      traces,
      ...(device && deviceToken ? { device: { token: deviceToken, channel: device } } : {}),
      staticDir: opts.staticDir ?? DEFAULT_STATIC_DIR,
      log,
    });
    shutdown.add("gateway", () => gateway.stop());
    const { port } = await gateway.start();
    wechatRuntime = await runWeChat({ config, paths, sessions, approvals, bus, log,
      onReplyDelivery: (ok, error) => traces.note("wechat", { type: "delivery", ok, ...(error ? { error } : {}) }) });
    shutdown.add("wechat", () => wechatRuntime?.stop());
    wiki?.start();
    await scheduler.start();
    const host = config.web.host.includes(":") ? `[${config.web.host}]` : config.web.host;
    const url = `http://${host}:${port}`;
    log.info({
      url,
      model: `${model.provider}/${model.id}`,
      backgroundModel: `${backgroundModel.provider}/${backgroundModel.id}`,
      wechat: config.wechat.enabled,
      device: !!device,
      mcpServers: Object.keys(config.mcpServers ?? {}).length,
      webSearch: config.webSearch?.provider,
      speechToText: !!config.stt,
      heartbeat: config.heartbeat?.every ?? SCHEDULER_DEFAULTS.heartbeatEvery,
    }, "vexd started");

    return {
      url,
      port,
      async stop() {
        await shutdown.run();
        log.info("vexd stopped");
      },
    };
  } catch (error) {
    await shutdown.run();
    throw error;
  }
}

/** Wiki tools that publish to or rewrite the owner's repository; each call is confirmed. */
const WIKI_PUBLISHING_TOOLS = ["wiki_bootstrap", "wiki_rollback", "wiki_rebuild"];

/** A wiki compilation run succeeds only with a checked reply and no path whose latest wiki write failed. */
function wikiReply(session: Session, context: WikiRunContext): string {
  const outcome = session.completionOutcome;
  const failedPaths = unresolvedWikiWrites(context);
  if (failedPaths.length) throw new Error(`Wiki compilation tool failed for ${failedPaths.join(", ")}`);
  const reply = session.successfulReply;
  if (outcome.successful && reply) return reply;
  throw new Error(outcome.failureReason ?? "The wiki run did not finish");
}
