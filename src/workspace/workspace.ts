import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../store/atomic.js";
import { withFileLock } from "../store/fileLock.js";
import { WORKSPACE_TEMPLATES } from "./templates.js";

export async function ensureWorkspace(dir: string): Promise<void> {
  await mkdir(join(dir, "memory"), { recursive: true });
  await mkdir(join(dir, "skills"), { recursive: true });
  for (const [name, content] of Object.entries(WORKSPACE_TEMPLATES)) {
    try {
      await writeFile(join(dir, name), content, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

export async function readWorkspaceFile(dir: string, name: string): Promise<string> {
  try {
    return await readFile(join(dir, name), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

export class WorkspaceConflictError extends Error {}

/**
 * Saves an owner edit under the same per-file lock the file tools use. With base (the
 * text the editor loaded), a file that changed since then is left alone instead of
 * being overwritten; an unchanged editor never rewrites the file.
 */
export async function saveWorkspaceFile(dir: string, name: string, text: string, base?: string): Promise<void> {
  await withFileLock(join(dir, name), async (target) => {
    const current = await readWorkspaceFile(dir, name);
    if (current === text) return;
    if (base !== undefined && current !== base) {
      throw new WorkspaceConflictError(`${name} changed after it was opened; reload it and apply your edits again`);
    }
    await writeFileAtomic(target, text, current === "" ? 0o644 : undefined);
  });
}

/**
 * Appends to a workspace file under the same per-file lock as the file tools, so an append never
 * lands between another writer's read and its replacement of the file (which would discard it).
 */
export async function appendWorkspaceFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await withFileLock(path, (target) => appendFile(target, text, "utf8"));
}

/** Appends a marked entry only when that exact marker is absent from the locked file. */
export async function appendWorkspaceFileOnce(path: string, marker: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await withFileLock(path, async (target) => {
    let current = "";
    let exists = true;
    try {
      current = await readFile(target, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      exists = false;
    }
    if (current.includes(marker)) return;
    const separator = current ? `${current.endsWith("\n") ? "" : "\n"}\n` : "";
    const entry = `${marker.trim()}\n${text.trim()}\n`;
    await writeFileAtomic(target, `${current}${separator}${entry}`, exists ? undefined : 0o644);
  });
}

export const DAILY_NOTE = /^memory\/\d{4}-\d{2}-\d{2}\.md$/;

/** Daily notes as workspace paths, newest first. */
export async function listDailyNotes(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(dir, "memory"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.map((name) => `memory/${name}`).filter((name) => DAILY_NOTE.test(name)).sort().reverse();
}

/** Lines of each always-loaded file that reach the model; the rest is cut off. */
export const RESIDENT_LINE_LIMITS: Record<string, number> = { "SOUL.md": 200, "USER.md": 200, "MEMORY.md": 100 };

export function residentLimitWarning(name: string, text: string): string | undefined {
  const limit = RESIDENT_LINE_LIMITS[name];
  const content = text.trim();
  if (!limit || !content) return undefined;
  const lines = content.split("\n").length;
  return lines > limit ? `${name} has ${lines} lines; only the first ${limit} reach the model. Shorten it to keep everything.` : undefined;
}

export const MEMORY_BYTE_LIMIT = 32 * 1024;

/**
 * Agent writes keep MEMORY.md within its resident line limit and a total size cap. A file already
 * over a limit may still be shrunk step by step.
 */
export function assertMemoryFileLimits(workspace: string, target: string, text: string, previous?: string): void {
  if (resolve(target) !== join(resolve(workspace), "MEMORY.md")) return;
  const limit = RESIDENT_LINE_LIMITS["MEMORY.md"]!;
  const lineCount = (value: string) => value.trim() ? value.trim().split("\n").length : 0;
  const lines = lineCount(text);
  const bytes = Buffer.byteLength(text, "utf8");
  const shrinks = previous !== undefined && lines <= lineCount(previous) && bytes <= Buffer.byteLength(previous, "utf8");
  if (shrinks) return;
  if (lines > limit) throw new Error(`MEMORY.md would have ${lines} lines, over the ${limit}-line limit; merge or remove older entries first`);
  if (bytes > MEMORY_BYTE_LIMIT) throw new Error("MEMORY.md would exceed 32 KB; merge or remove older entries first");
}
