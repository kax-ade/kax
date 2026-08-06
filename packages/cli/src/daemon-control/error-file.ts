import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { EXIT_CODE_FOR_KIND, type DaemonErrorKind } from "./errors.js";
import { ensureStateDir, errorPath } from "./paths.js";

/**
 * `<stateDir>/daemon.error.json` — the only channel a *detached* daemon has back to whoever tried
 * to start it (bundled-daemon design §8.4). One-shot: written when a start fails or the process
 * dies fatally, deleted by the next successful start.
 */
const DaemonErrorFileSchema = z.object({
  at: z.string().min(1),
  exitCode: z.number().int(),
  kind: z.string().min(1),
  message: z.string(),
  hint: z.string(),
  logTail: z.array(z.string()),
});

export interface DaemonErrorFile {
  at: string;
  exitCode: number;
  kind: DaemonErrorKind;
  message: string;
  hint: string;
  logTail: string[];
}

export interface DaemonErrorFileInput {
  kind: DaemonErrorKind;
  message: string;
  hint: string;
  logTail: string[];
  /** Defaults to the exit code the kind maps to (§7.9). */
  exitCode?: number;
  at?: string;
}

export function writeDaemonErrorFile(stateDir: string, input: DaemonErrorFileInput): DaemonErrorFile {
  const record: DaemonErrorFile = {
    at: input.at ?? new Date().toISOString(),
    exitCode: input.exitCode ?? EXIT_CODE_FOR_KIND[input.kind],
    kind: input.kind,
    message: input.message,
    hint: input.hint,
    logTail: input.logTail,
  };
  ensureStateDir(stateDir);
  // Temp-write + rename: a reader must never see a half-written record.
  const temp = join(stateDir, `.daemon.error.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, errorPath(stateDir));
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may never have been created; the original failure is what matters.
    }
    throw err;
  }
  return record;
}

export function readDaemonErrorFile(stateDir: string): DaemonErrorFile | null {
  let raw: string;
  try {
    raw = readFileSync(errorPath(stateDir), "utf8");
  } catch {
    return null;
  }
  try {
    return DaemonErrorFileSchema.parse(JSON.parse(raw)) as DaemonErrorFile;
  } catch {
    return null;
  }
}

export function clearDaemonErrorFile(stateDir: string): void {
  try {
    unlinkSync(errorPath(stateDir));
  } catch {
    // Absent is the normal case.
  }
}
