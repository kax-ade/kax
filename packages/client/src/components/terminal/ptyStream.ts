/**
 * The rules of the PTY byte channel, with no renderer and no React in them.
 *
 * Split out of `TerminalView.tsx` for the same reason `sessionEditorInput.ts` was split out of
 * `panes.tsx`: everything in the view needs a DOM and a terminal emulator, and the decisions that
 * are actually easy to get wrong - which frame is next, what a gap means, how a fixed-size screen
 * is fitted into a pane that is the wrong shape - are arithmetic. Kept here they are testable
 * without either.
 *
 * The protocol half is stated in `@cadre/protocol`'s `pty.ts`: a client feeds
 * `pty.snapshot.dataB64` and then every `pty.output.dataB64` into whatever terminal it has, and
 * `snapshot.seq` is "the last chunk folded into this snapshot", so `seq + 1` is the next frame it
 * should see. A gap means frames were missed and the client must re-attach.
 */

import type { PtyOutputMsg, PtySnapshotMsg } from "@cadre/protocol";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "@cadre/protocol";

/** A frame off the wire: exactly the two message types the terminal channel delivers. */
export type PtyFrame = PtySnapshotMsg | PtyOutputMsg;

/**
 * The attribute marking the element a terminal pane should focus.
 *
 * Here rather than in `xtermSink.ts` so that `workbench/panes.tsx` can name the target without
 * importing the renderer - and with it xterm's stylesheet - into the workbench graph. It is set on
 * xterm's own hidden textarea, which is the element that actually receives keystrokes.
 */
export const TERMINAL_FOCUS_ATTR = "data-cadre-terminal";

/**
 * What a terminal should do with a frame, given the sequence number it expects next.
 *
 * - `reset` - a snapshot: clear whatever is on screen and replay these bytes. A snapshot is a
 *   *prefix chosen to reproduce a screen*, not a delta, so writing it on top of existing content
 *   would double every line still in the ring.
 * - `write` - the next chunk, in order.
 * - `ignore` - a chunk already folded into the snapshot (or one that arrived before it). Writing it
 *   again would duplicate bytes that are already on screen.
 * - `reattach` - a gap. There is no `fromSeq` on this channel, so the only way back to a coherent
 *   screen is a fresh `pty.attach` and the snapshot it answers with.
 */
export type PtyAction =
  | { kind: "reset"; bytes: Uint8Array; nextSeq: number; cols: number; rows: number; truncated: boolean }
  | { kind: "write"; bytes: Uint8Array; nextSeq: number }
  | { kind: "ignore" }
  | { kind: "reattach" };

/**
 * Decide what a frame means.
 *
 * `expected` is `undefined` before the first snapshot. An output frame arriving then is **ignored**
 * rather than treated as a gap: `pty.attach` is answered with exactly one snapshot whose `seq`
 * already covers everything the ring holds, so a chunk that overtakes it on the way in is content
 * the snapshot is about to carry anyway. Calling it a gap would re-attach in response to the
 * ordinary case, which is a loop.
 */
export function ptyAction(expected: number | undefined, frame: PtyFrame): PtyAction {
  if (frame.type === "pty.snapshot") {
    return {
      kind: "reset",
      bytes: decodeBase64(frame.dataB64),
      // `seq` is the last chunk folded in, so the next frame is the one after it. A just-spawned
      // PTY reports `seq: -1` (protocol `pty.test.ts` pins that), which correctly expects 0.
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
 * base64 without Node's `Buffer`: this runs in a webview.
 *
 * Chunked, because `String.fromCharCode(...bytes)` spreads into the argument list and a snapshot is
 * tens of kilobytes - enough to overflow the call stack on some engines. Same shape as
 * `fs/daemonClient.ts`'s encoder, and deliberately not imported from `@cadre/crypto`: terminal
 * bytes are not a cryptographic payload and the terminal must not depend on that graph.
 */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.byteLength)));
  }
  return btoa(binary);
}

export function decodeBase64(text: string): Uint8Array {
  if (text === "") return new Uint8Array(0);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Keystrokes as the wire wants them: raw bytes, base64, UTF-8 for anything above ASCII. */
export function encodeKeystroke(data: string): string {
  return encodeBase64(new TextEncoder().encode(data));
}

/**
 * The largest number of *bytes* one `pty.input` may carry.
 *
 * `@cadre/protocol` caps `dataB64` at 64 KiB of **base64**, which is 48 KiB of bytes, and the cap is a
 * zod `.max()` - so an oversized frame is not truncated, it is **rejected before the daemon looks at
 * it**, and the keystrokes reach no process. 32 KiB leaves headroom: base64 of 32 KiB is 43,692
 * characters, comfortably under the limit whatever rounding a future encoder does.
 *
 * This matters because `onData` is not one keystroke. A **paste** arrives as a single event carrying
 * the whole clipboard, and a terminal is a normal place to paste a log or a diff into.
 */
export const MAX_PTY_INPUT_BYTES = 32 * 1024;

/**
 * One keystroke event as one or more wire-legal payloads, in order.
 *
 * Split on **byte** boundaries rather than character ones, deliberately: this is a byte channel, the
 * daemon writes what it is given straight to the PTY master, and the frames travel in order on one
 * connection - so a multi-byte character straddling two frames is reassembled by the terminal at the
 * far end exactly as it would be by a slow write to a real TTY. Splitting on characters instead would
 * mean measuring UTF-8 twice and would still not make a partial sequence impossible.
 */
export function encodeKeystrokeChunks(data: string, maxBytes: number = MAX_PTY_INPUT_BYTES): string[] {
  const bytes = new TextEncoder().encode(data);
  if (bytes.byteLength === 0) return [];
  const out: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += maxBytes) {
    out.push(encodeBase64(bytes.subarray(offset, Math.min(offset + maxBytes, bytes.byteLength))));
  }
  return out;
}

/**
 * The most a screen is magnified to fill a pane.
 *
 * There has to be a cap and it has to be arbitrary. Uncapped, a terminal on a wide monitor is scaled
 * four or five times and the transformed text is both enormous and visibly soft - past roughly 2x the
 * rescaling artefact is the loudest thing on screen, and nobody reads a terminal at 40 px.
 */
export const MAX_LETTERBOX_SCALE = 2;

/**
 * How much to scale a fixed-size screen so it fits the pane it is shown in (§7.3).
 *
 * The size belongs to the **binding**, so nothing here resizes the terminal - not the cell grid, not
 * the column count. What a viewer gets is a *picture* of the binding's screen, fitted: a pane of the
 * wrong shape pads, a pane too small shrinks it, a pane with room to spare enlarges it up to
 * {@link MAX_LETTERBOX_SCALE}. That is what "viewers letterbox rather than resize" means when the
 * grid cannot change - and it is why clipping is not an option, since a clipped terminal hides the
 * line the agent is asking its question on.
 *
 * A zero or negative measurement (a pane that has not been laid out yet, a hidden tab) yields 1
 * rather than 0 - a scale of 0 collapses the element and, being indistinguishable from "not laid
 * out", would never recover.
 */
export function letterboxScale(
  container: { width: number; height: number },
  natural: { width: number; height: number },
): number {
  if (natural.width <= 0 || natural.height <= 0) return 1;
  if (container.width <= 0 || container.height <= 0) return 1;
  return Math.min(MAX_LETTERBOX_SCALE, container.width / natural.width, container.height / natural.height);
}

/**
 * How many cells fit in a box.
 *
 * **Both kinds of terminal need this, which is why it lives here.** It was written for the shell,
 * where the honest answer has always been to give the program the size of the space it is shown in;
 * an agent PTY letterboxed instead, because §7.3 made its grid a property of the binding. With
 * `pty.resize` the two answer the same way — the view that is *driving* the terminal fits it to its
 * pane, and the views that are not still letterbox a picture of the result
 * ({@link letterboxScale}).
 *
 * Three properties, each of which is a real failure if missing:
 *
 * - **At least 1x1.** A pane that has not been laid out measures zero; `xterm.resize(0, 0)` throws,
 *   and a `shell.resize` or `pty.resize` of 0 is rejected by the protocol's own bounds.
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
