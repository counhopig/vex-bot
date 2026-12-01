import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../store/atomic.js";

export interface ConsolidationWork {
  prompt: string;
  /** Workspace-relative daily note paths and the SHA-256 of their exact contents. */
  notes: Record<string, string>;
}

interface CompletionState {
  version: 1;
  notes: Record<string, string>;
}

function datesFor(now: number): string[] {
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    const date = new Date(now);
    date.setDate(date.getDate() - i);
    dates.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`);
  }
  return dates;
}

function promptFor(dates: string[]): string {
  return [
    `Read the daily notes of the last seven days (${dates.map((date) => `memory/${date}.md`).join(", ")}; skip files that do not exist), plus MEMORY.md and USER.md.`,
    "Distil what recurs or is clearly important into MEMORY.md and USER.md, merge duplicate entries, remove stale ones, and keep MEMORY.md under 100 lines.",
    "Leave scheduled tasks out of both files and remove any entries about them: the scheduler owns that runtime state.",
    "Edit only files inside the workspace and send no message to the owner.",
  ].join("\n");
}

function validCursor(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const state = value as Partial<CompletionState>;
  if (state.version !== 1 || !state.notes || typeof state.notes !== "object" || Array.isArray(state.notes)) return {};
  if (Object.values(state.notes).some((hash) => typeof hash !== "string")) return {};
  return { ...state.notes };
}

async function readCursor(path: string): Promise<Record<string, string>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return validCursor(JSON.parse(text) as unknown);
  } catch {
    return {};
  }
}

/** Detects new or changed daily notes and records their content snapshot only after a successful run. */
export function createConsolidation(options: {
  workspace: string;
  statePath: string;
  run: (prompt: string, signal: AbortSignal) => Promise<unknown>;
  onSkip?: (reason: string) => void;
}): {
  due(now: number): Promise<ConsolidationWork | null>;
  run(work: ConsolidationWork, signal: AbortSignal): Promise<void>;
} {
  return {
    async due(now) {
      const dates = datesFor(now);
      const notes: Record<string, string> = {};
      for (const date of dates) {
        const name = `memory/${date}.md`;
        let content: string;
        try {
          content = await readFile(join(options.workspace, "memory", `${date}.md`), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (content.trim()) notes[name] = createHash("sha256").update(content, "utf8").digest("hex");
      }
      if (Object.keys(notes).length === 0) { options.onSkip?.("empty"); return null; }
      const cursor = await readCursor(options.statePath);
      if (!Object.entries(notes).some(([name, hash]) => cursor[name] !== hash)) { options.onSkip?.("unchanged"); return null; }
      return { prompt: promptFor(dates), notes };
    },
    async run(work, signal) {
      signal.throwIfAborted();
      await options.run(work.prompt, signal);
      signal.throwIfAborted();
      const state: CompletionState = { version: 1, notes: work.notes };
      await writeFileAtomic(options.statePath, JSON.stringify(state, null, 2), 0o600);
    },
  };
}
