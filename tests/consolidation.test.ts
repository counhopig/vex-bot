import { createHash } from "node:crypto";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConsolidation } from "../src/workspace/consolidation.js";
import { makeTmpDir, removeTmpDir } from "./helpers/tmp.js";

const DAY = 86_400_000;
const NOW = new Date(2026, 9, 11, 3).getTime();
const DATES = ["2026-10-11", "2026-10-10", "2026-10-09", "2026-10-08", "2026-10-07", "2026-10-06", "2026-10-05"];
const EXPECTED_PROMPT = [
  `Read the daily notes of the last seven days (${DATES.map((date) => `memory/${date}.md`).join(", ")}; skip files that do not exist), plus MEMORY.md and USER.md.`,
  "Distil what recurs or is clearly important into MEMORY.md and USER.md, merge duplicate entries, remove stale ones, and keep MEMORY.md under 100 lines.",
  "Leave scheduled tasks out of both files and remove any entries about them: the scheduler owns that runtime state.",
  "Edit only files inside the workspace and send no message to the owner.",
].join("\n");

let dir: string;
let workspace: string;
let statePath: string;

beforeEach(async () => {
  dir = await makeTmpDir();
  workspace = join(dir, "workspace");
  statePath = join(dir, "state", "consolidation.json");
});
afterEach(async () => { await removeTmpDir(dir); });

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function writeNote(date: string, content: string): Promise<string> {
  const path = join(workspace, "memory", `${date}.md`);
  await mkdir(join(workspace, "memory"), { recursive: true });
  await writeFile(path, content, "utf8");
  return path;
}

function fixture(run = vi.fn(async () => "done"), onSkip?: (reason: string) => void) {
  return { run, consolidation: createConsolidation({ workspace, statePath, run, ...(onSkip ? { onSkip } : {}) }) };
}

describe("memory consolidation admission", () => {
  it("reports an empty window without starting a run", async () => {
    const run = vi.fn(async () => "done");
    const onSkip = vi.fn();
    const { consolidation } = fixture(run, onSkip);

    await expect(consolidation.due(NOW)).resolves.toBeNull();

    expect(onSkip).toHaveBeenCalledWith("empty");
    expect(run).not.toHaveBeenCalled();
  });

  it("admits nonblank notes with all seven prompt dates and exact content hashes", async () => {
    await writeNote("2026-10-11", "# Today\n");
    await writeNote("2026-10-09", " \n\t\n");
    await writeNote("2026-10-04", "outside the window\n");
    const { consolidation } = fixture();

    const work = await consolidation.due(NOW);
    expect(work).toEqual({
      prompt: EXPECTED_PROMPT,
      notes: { "memory/2026-10-11.md": sha256("# Today\n") },
    });
  });

  it("reports an unchanged later window without another run and ignores mtime-only changes", async () => {
    const path = await writeNote("2026-10-10", "remember this\n");
    const onSkip = vi.fn();
    const { consolidation, run } = fixture(vi.fn(async () => "done"), onSkip);
    const work = await consolidation.due(NOW);
    expect(work).not.toBeNull();
    await consolidation.run(work!, new AbortController().signal);

    await utimes(path, new Date(NOW + DAY), new Date(NOW + DAY));
    await expect(consolidation.due(NOW + DAY)).resolves.toBeNull();

    expect(onSkip).toHaveBeenCalledWith("unchanged");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("admits edited content with its new hash", async () => {
    const path = join(workspace, "memory", "2026-10-11.md");
    await writeNote("2026-10-11", "before\n");
    const { consolidation } = fixture();
    const original = await consolidation.due(NOW);
    await consolidation.run(original!, new AbortController().signal);

    await writeFile(path, "after\n", "utf8");
    const edited = await consolidation.due(NOW);
    expect(edited?.notes).toEqual({ "memory/2026-10-11.md": sha256("after\n") });
  });

  it("stores the admitted snapshot and readmits an edit made during a pending run", async () => {
    const path = await writeNote("2026-10-11", "before\n");
    let releaseRun!: () => void;
    const runMayFinish = new Promise<void>((resolve) => { releaseRun = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const run = vi.fn(async () => {
      markStarted();
      await runMayFinish;
      return "done";
    });
    const { consolidation } = fixture(run);
    const original = await consolidation.due(NOW);
    const pending = consolidation.run(original!, new AbortController().signal);
    await started;

    await writeFile(path, "after\n", "utf8");
    releaseRun();
    await pending;

    expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({
      version: 1,
      notes: { "memory/2026-10-11.md": sha256("before\n") },
    });
    const edited = await consolidation.due(NOW);
    expect(edited?.notes).toEqual({ "memory/2026-10-11.md": sha256("after\n") });
  });

  it("does not admit work only because a note left the seven-day window", async () => {
    await writeNote("2026-10-05", "oldest note\n");
    const { consolidation } = fixture();
    const work = await consolidation.due(NOW);
    await consolidation.run(work!, new AbortController().signal);

    await expect(consolidation.due(NOW + DAY)).resolves.toBeNull();
  });

  it("retains the old cursor after failed and aborted runs", async () => {
    await writeNote("2026-10-11", "already consolidated\n");
    const run = vi.fn(async () => "done");
    const { consolidation } = fixture(run);
    const original = await consolidation.due(NOW);
    await consolidation.run(original!, new AbortController().signal);
    const cursor = await readFile(statePath, "utf8");

    await writeNote("2026-10-10", "new material\n");
    const work = await consolidation.due(NOW);
    run.mockRejectedValueOnce(new Error("provider failed"));
    await expect(consolidation.run(work!, new AbortController().signal)).rejects.toThrow("provider failed");
    expect(await readFile(statePath, "utf8")).toBe(cursor);

    const controller = new AbortController();
    run.mockImplementationOnce(async () => { controller.abort(new Error("aborted")); return "ignored"; });
    await expect(consolidation.run(work!, controller.signal)).rejects.toThrow("aborted");
    expect(await readFile(statePath, "utf8")).toBe(cursor);
    await expect(consolidation.due(NOW)).resolves.toEqual(work);
  });

  it.each([
    ["corrupt JSON", "{"],
    ["a wrong version", JSON.stringify({ version: 2, notes: {} })],
    ["an invalid cursor", JSON.stringify({ version: 1, notes: [] })],
  ])("treats %s as an empty cursor and writes valid state after success", async (_name, stored) => {
    await writeNote("2026-10-11", "existing material\n");
    await mkdir(join(dir, "state"), { recursive: true });
    await writeFile(statePath, stored, "utf8");
    const { consolidation } = fixture();

    const work = await consolidation.due(NOW);
    expect(work?.notes).toEqual({ "memory/2026-10-11.md": sha256("existing material\n") });
    await consolidation.run(work!, new AbortController().signal);
    expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ version: 1, notes: work!.notes });
    await expect(consolidation.due(NOW)).resolves.toBeNull();
  });
});
