/**
 * The rules of a **shell** terminal's byte channel, with no renderer and no React in them.
 *
 * Split out for the same reason `ptyStream.ts` is: what is easy to get wrong here — which frame is
 * next, what a gap means, how many cells fit in a box — is arithmetic, and arithmetic is testable
 * without a DOM or an emulator.
 *
 * The sequencing rule is deliberately **the same one** an agent PTY uses, because it is the same
 * daemon-side mechanism: one snapshot per attach, `snapshot.seq` is the last chunk folded into it,
 * and a gap means re-attach because a byte channel has no `fromSeq`. What differs is everything
 * around it — the terminal resizes, so a snapshot at a new size is a *resize*, not a new binding.
 */

import type { ShellOutputMsg, ShellSnapshotMsg } from "@cadre/protocol";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "@cadre/protocol";
import { decodeBase64 } from "../terminal/ptyStream.js";

export type ShellFrame = ShellSnapshotMsg | ShellOutputMsg;

export type ShellAction =
  | { kind: "reset"; bytes: Uint8Array; nextSeq: number; cols: number; rows: number; truncated: boolean }
  | { kind: "write"; bytes: Uint8Array; nextSeq: number }
  | { kind: "ignore" }
  | { kind: "reattach" };

/**
 * Decide what a frame means.
 *
 * `expected` is `undefined` before the first snapshot, and an output frame arriving then is
 * **ignored** rather than treated as a gap: the attach is answered with exactly one snapshot whose
 * `seq` already covers everything the ring holds, so a chunk that overtakes it carries content the
 * snapshot is about to carry anyway. Calling that a gap would re-attach in response to the ordinary
 * case, which is a loop.
 */
export function shellAction(expected: number | undefined, frame: ShellFrame): ShellAction {
  if (frame.type === "shell.snapshot") {
    return {
      kind: "reset",
      bytes: decodeBase64(frame.dataB64),
      // A just-opened terminal reports `seq: -1` — nothing emitted yet — which correctly expects 0.
      nextSeq: frame.seq + 1,
      cols: frame.cols,
      rows: frame.rows,
      truncated: frame.truncated,
    };
  }
  if (expected === undefined) return { kind: "ignore" };
  if (frame.seq < expected) return { kind: "ignore" };
  if (frame.seq > expected) return { kind: "reattach" };
  return { kind: "write", bytes: decodeBase64(frame.dataB64), nextSeq: frame.seq + 1 };
}

/**
 * How many cells fit in a box — the calculation an agent PTY does not need.
 *
 * A `pty`-mode terminal letterboxes: the grid is the binding's and the view scales a picture of it
 * (§7.3). A shell has no binding, so the honest answer is to give the program the size of the space
 * it is being shown in, which is what every other terminal emulator does.
 *
 * Three properties, each of which is a real failure if missing:
 *
 * - **At least 1x1.** A pane that has not been laid out measures zero; `xterm.resize(0, 0)` throws,
 *   and a `shell.resize` of 0 is rejected by the protocol's own bounds.
 * - **Capped** at the protocol's maximum, so a very large window cannot ask the daemon to allocate a
 *   screen buffer of an arbitrary size.
 * - **Floored**, never rounded: a rounded-up column is one the renderer draws and the program
 *   believes it has, half of it outside the box.
 */
export function fitToBox(
  box: { width: number; height: number },
  cell: { width: number; height: number },
): { cols: number; rows: number } {
  if (!(cell.width > 0) || !(cell.height > 0)) return { cols: 1, rows: 1 };
  return {
    cols: clamp(Math.floor(box.width / cell.width), MAX_TERMINAL_COLS),
    rows: clamp(Math.floor(box.height / cell.height), MAX_TERMINAL_ROWS),
  };
}

function clamp(value: number, max: number): number {
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(value, max);
}

/**
 * One cell's size, derived from a rendered grid.
 *
 * Read this way rather than from xterm's internals because the internals are private: `naturalSize`
 * is the terminal's own measured pixel box and the grid it was built at is known, so their ratio is
 * the cell — using only the public surface, and staying correct if the font or the zoom changes.
 * Zero when the terminal has not been laid out, which {@link fitToBox} reads as "do not resize".
 */
export function cellSizeOf(
  natural: { width: number; height: number },
  grid: { cols: number; rows: number },
): { width: number; height: number } {
  if (grid.cols < 1 || grid.rows < 1) return { width: 0, height: 0 };
  return { width: natural.width / grid.cols, height: natural.height / grid.rows };
}

/** A panel title: the directory the shell is in, which is what a user recognises it by. */
export function shellPanelTitle(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? cwd;
}
