import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_TEMPLATES } from "../src/workspace/templates.js";
import * as workspace from "../src/workspace/workspace.js";
import { appendWorkspaceFile, ensureWorkspace, listDailyNotes, readWorkspaceFile, residentLimitWarning, saveWorkspaceFile, WorkspaceConflictError } from "../src/workspace/workspace.js";
import { writeFileAtomic } from "../src/store/atomic.js";
import { withFileLock } from "../src/store/fileLock.js";
import { makeTmpDir, removeTmpDir } from "./helpers/tmp.js";

const atomicFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock("../src/store/atomic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/atomic.js")>();
  return {
    ...actual,
    writeFileAtomic: vi.fn((...args: Parameters<typeof actual.writeFileAtomic>) => atomicFailure.enabled
      ? Promise.reject(new Error("injected write failure"))
      : actual.writeFileAtomic(...args)),
  };
});

let dir: string;
beforeEach(async () => { dir = await makeTmpDir(); });
afterEach(async () => { await removeTmpDir(dir); });

describe("ensureWorkspace", () => {
  it("creates directories and template files", async () => {
    const ws = join(dir, "ws");
    await ensureWorkspace(ws);
    expect((await stat(join(ws, "memory"))).isDirectory()).toBe(true);
    expect((await stat(join(ws, "skills"))).isDirectory()).toBe(true);
    for (const [name, content] of Object.entries(WORKSPACE_TEMPLATES)) {
      expect(await readFile(join(ws, name), "utf8")).toBe(content);
    }
    expect(await readFile(join(ws, "HEARTBEAT.md"), "utf8")).toBe("");
  });

  it("never overwrites existing files", async () => {
    await ensureWorkspace(dir);
    await writeFile(join(dir, "SOUL.md"), "my soul", "utf8");
    await ensureWorkspace(dir);
    expect(await readFile(join(dir, "SOUL.md"), "utf8")).toBe("my soul");
  });
});

describe("readWorkspaceFile", () => {
  it("returns an empty string for a missing file", async () => {
    expect(await readWorkspaceFile(dir, "nope.md")).toBe("");
  });
});

describe("saveWorkspaceFile", () => {
  it("writes when the file still matches what the editor loaded, and refuses otherwise", async () => {
    await saveWorkspaceFile(dir, "USER.md", "first", "");
    expect(await readFile(join(dir, "USER.md"), "utf8")).toBe("first");
    await writeFile(join(dir, "USER.md"), "changed elsewhere");
    await expect(saveWorkspaceFile(dir, "USER.md", "mine", "first")).rejects.toBeInstanceOf(WorkspaceConflictError);
    // An editor that was not changed never rewrites the file.
    await saveWorkspaceFile(dir, "USER.md", "changed elsewhere", "first");
    expect(await readFile(join(dir, "USER.md"), "utf8")).toBe("changed elsewhere");
  });
});

describe("appendWorkspaceFile", () => {
  it("waits for a read-modify-write in progress instead of being overwritten by it", async () => {
    const note = join(dir, "memory", "2026-10-11.md");
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(note, "existing\n");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    // An edit that has read the file and has not yet replaced it.
    const edit = withFileLock(note, async (target) => {
      const before = await readFile(target, "utf8");
      started();
      await held;
      await writeFileAtomic(target, before.replace("existing", "edited"));
    });
    await reading;
    const append = appendWorkspaceFile(note, "remembered\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([edit, append]);
    expect(await readFile(note, "utf8")).toBe("edited\nremembered\n");
  });
});

describe("appendWorkspaceFileOnce", () => {
  it("creates the parent and appends one trimmed entry across sequential and concurrent calls", async () => {
    const note = join(dir, "new", "memory", "2026-10-11.md");
    const marker = "<!-- vex-compaction:checkpoint-1 -->";
    await Promise.all([
      workspace.appendWorkspaceFileOnce(note, marker, "  remembered fact  \n"),
      workspace.appendWorkspaceFileOnce(note, marker, "  remembered fact  \n"),
      workspace.appendWorkspaceFileOnce(note, marker, "  remembered fact  \n"),
    ]);
    await workspace.appendWorkspaceFileOnce(note, marker, "a duplicate with different text");
    expect(await readFile(note, "utf8")).toBe(`${marker}\nremembered fact\n`);

    await workspace.appendWorkspaceFileOnce(note, "<!-- vex-compaction:checkpoint-2 -->", "second fact");
    expect(await readFile(note, "utf8")).toBe(`${marker}\nremembered fact\n\n<!-- vex-compaction:checkpoint-2 -->\nsecond fact\n`);
  });

  it("preserves the mode of an existing empty note", async () => {
    const note = join(dir, "memory", "2026-10-11.md");
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(note, "", { encoding: "utf8", mode: 0o600 });

    await workspace.appendWorkspaceFileOnce(note, "<!-- checkpoint -->", "remembered");

    expect((await stat(note)).mode & 0o777).toBe(0o600);
    expect(await readFile(note, "utf8")).toBe("<!-- checkpoint -->\nremembered\n");
  });

  it("leaves the original intact after a write failure and retries one complete entry", async () => {
    const note = join(dir, "memory", "2026-10-11.md");
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(note, "existing\n");
    const marker = "<!-- vex-compaction:atomic-checkpoint -->";
    const atomic = vi.mocked(writeFileAtomic);
    atomic.mockClear();
    atomicFailure.enabled = true;
    try {
      await expect(workspace.appendWorkspaceFileOnce(note, marker, "complete memory")).rejects.toThrow("injected write failure");
      expect(await readFile(note, "utf8")).toBe("existing\n");
    } finally {
      atomicFailure.enabled = false;
    }

    await workspace.appendWorkspaceFileOnce(note, marker, "complete memory");
    await workspace.appendWorkspaceFileOnce(note, marker, "duplicate memory");
    expect(await readFile(note, "utf8")).toBe(`existing\n\n${marker}\ncomplete memory\n`);
    expect(atomic).toHaveBeenCalledTimes(2);
  });

  it("uses the same per-file lock as a read-modify-write", async () => {
    const note = join(dir, "memory", "2026-10-11.md");
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(note, "existing\n");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const edit = withFileLock(note, async (target) => {
      const before = await readFile(target, "utf8");
      started();
      await held;
      await writeFileAtomic(target, before.replace("existing", "edited"));
    });
    await reading;
    const append = workspace.appendWorkspaceFileOnce(note, "<!-- checkpoint -->", "remembered");
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([edit, append]);
    expect(await readFile(note, "utf8")).toBe("edited\n\n<!-- checkpoint -->\nremembered\n");
  });
});

describe("listDailyNotes", () => {
  it("lists only dated notes, newest first", async () => {
    expect(await listDailyNotes(dir)).toEqual([]);
    await mkdir(join(dir, "memory", "2026-10-06.md"), { recursive: true });
    for (const name of ["2026-10-04.md", "2026-10-05.md", "draft.md", "2026-10-05.txt"]) await writeFile(join(dir, "memory", name), "x");
    expect(await listDailyNotes(dir)).toEqual(["memory/2026-10-06.md", "memory/2026-10-05.md", "memory/2026-10-04.md"]);
  });
});

describe("residentLimitWarning", () => {
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`).join("\n");

  it("warns when an always-loaded file is longer than the part the model sees", () => {
    expect(residentLimitWarning("SOUL.md", lines(201))).toBe("SOUL.md has 201 lines; only the first 200 reach the model. Shorten it to keep everything.");
    expect(residentLimitWarning("MEMORY.md", lines(101))).toContain("only the first 100");
  });

  it("stays quiet within the limit, for trailing blank lines and for other files", () => {
    expect(residentLimitWarning("SOUL.md", `${lines(200)}\n\n\n`)).toBeUndefined();
    expect(residentLimitWarning("USER.md", "")).toBeUndefined();
    expect(residentLimitWarning("HEARTBEAT.md", lines(500))).toBeUndefined();
  });
});
