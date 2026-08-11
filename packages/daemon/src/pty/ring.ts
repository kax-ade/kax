/**
 * The late-joiner store for a PTY binding (design §7.4).
 *
 * §7.4 asks for "a server-side headless VT emulator maintaining screen state plus a bounded
 * scrollback ring, sending a snapshot then deltas". **This implements the ring and the sequence
 * tracking, and deliberately not the emulator.** The reason is the constraint that outranks it: a
 * snapshot shaped like a screen — cells, attributes, cursor — makes the daemon's protocol depend on
 * one renderer's model, and then has to be serialized *back* into bytes for every consumer that owns
 * a terminal already (`xterm.js`'s `write()`, a VS Code `Pseudoterminal`'s `onDidWrite`, a raw stdout
 * in `cadre attach`). A cell grid would be a rendering concern leaking into the daemon.
 *
 * So the snapshot is a **byte prefix chosen to be coherent**, which needs three things a naive
 * "replay everything retained" does not have:
 *
 * 1. **A boundary the screen agrees with.** Everything written before the last full-screen erase is
 *    invisible, so the snapshot starts there — but *only* once the stream has also established an
 *    absolute cursor position. An erase leaves the cursor where it was, so replaying from a bare
 *    `ESC[2J` puts the following text at column 0 in the joiner and wherever the cursor happened to be
 *    in the session. Requiring the cursor to be set makes the boundary self-contained; when it is not
 *    set, the older boundary stands, which only ever means replaying *more* bytes.
 * 2. **The terminal modes in effect at that boundary.** Alt screen, bracketed paste, cursor keys,
 *    mouse reporting and autowrap are sticky, and a terminal that missed `ESC[?7l` renders the
 *    following bytes differently. The state is captured *when the boundary is chosen*, not when the
 *    snapshot is taken, because the retained bytes replay every change made after it themselves.
 * 3. **Alt-screen bracketing.** `ESC[?1049h` hides the main screen, so it is a boundary; `ESC[?1049l`
 *    restores it, so the boundary reverts to whatever it was before the switch and the joiner replays
 *    through the whole episode. Its own terminal then saves and restores the same content.
 *
 * `truncated` says when eviction has taken the chosen boundary away, so the snapshot is a best effort
 * rather than an exact reproduction.
 */

/** 256 KiB: deep enough for a full TUI redraw plus scrollback, small enough to hold per session. */
export const DEFAULT_PTY_RING_BYTES = 256 * 1024;

/**
 * How long a chunk may be retained, when the caller asks for an age bound as well as a byte one.
 *
 * **"No transcript" was misleading** (spec §7). There is no *conversation* transcript, but this ring
 * is retained output, and shell output routinely contains secrets: a printed token, a `git remote`
 * with credentials in the URL, an `env` dump. A byte bound alone retains those for as long as the
 * terminal stays quiet — which for a shell is most of the time, since nothing redraws it while
 * nobody is typing. So a shell's ring is bounded by bytes *and* age, and 5 minutes is the window in
 * which a snapshot is still describing the screen somebody is looking at rather than something they
 * ran before lunch.
 *
 * Off by default (`Infinity`), because an agent binding's ring is a *screen* whose bytes are the
 * only description of it: evicting them by age would blank a TUI that has simply not redrawn.
 */
export const DEFAULT_SHELL_RING_AGE_MS = 5 * 60_000;
/**
 * Chunk-count ceiling, independent of the byte cap.
 *
 * The byte cap alone is not a bound on bookkeeping: a stream of very small writes costs one array
 * entry each while barely moving `retained`, and the newest chunk is always kept.
 */
const MAX_CHUNKS = 4096;

/** An unterminated CSI longer than this is not one; stop tracking it. */
const MAX_PENDING_CSI = 64;
/**
 * An OSC string can legitimately be long (a window title is a full command line), but it cannot be
 * unbounded: without a cap, a truncated OSC — no BEL, no ST — would leave the scanner inside a string
 * forever and every later clear and mode change would be invisible.
 */
const MAX_PENDING_OSC = 4096;

const ESC = 0x1b;
const CSI_INTRO = 0x5b; // '['
const OSC_INTRO = 0x5d; // ']'
const PRIVATE = 0x3f; // '?'
const BEL = 0x07;
const BACKSLASH = 0x5c;
const ED = 0x4a; // 'J'
const CUP = 0x48; // 'H'
const HVP = 0x66; // 'f' — the same operation under a different final byte
const SET = 0x68; // 'h'
const RESET = 0x6c; // 'l'
const ALT_SCREEN = 1049;

export interface PtySnapshotBytes {
  /** Mode preamble followed by the retained bytes since the chosen boundary. */
  bytes: Uint8Array;
  /** Sequence number of the last chunk folded in; the next frame a client expects is `seq + 1`. */
  seq: number;
  /** True when the ring dropped bytes the snapshot would otherwise have started from. */
  truncated: boolean;
}

type ScanState = "ground" | "esc" | "csi" | "osc" | "osc-esc";

/** A boundary and the sticky mode state that was in effect when it was chosen. */
interface Boundary {
  at: number;
  modes: [number, boolean][];
}

export interface PtyRingOptions {
  /** Retained bytes. Default {@link DEFAULT_PTY_RING_BYTES}. */
  limitBytes?: number;
  /** Retained age. Default `Infinity` — see {@link DEFAULT_SHELL_RING_AGE_MS} for who wants one. */
  maxAgeMs?: number;
  /** Clock, in epoch ms. Injected so the age bound is testable without waiting for it. */
  now?: () => number;
}

export class PtyRing {
  private readonly chunks: { seq: number; bytes: Uint8Array; at: number }[] = [];
  private retained = 0;
  private nextSeq = 0;
  /** Absolute offset (in bytes ever appended) of the first byte still retained. */
  private firstAbs = 0;
  /** Total bytes ever appended — the absolute position just past the newest byte. */
  private totalAbs = 0;
  /** The boundary in force. `at: 0` means "the beginning of the stream". */
  private boundary: Boundary = { at: 0, modes: [] };
  /**
   * A clear or alt-screen switch that has not yet been confirmed by an absolute cursor position.
   * Promoted to {@link boundary} when one arrives, discarded when printable output arrives first.
   */
  private candidate: Boundary | undefined;
  /** The boundary to return to when the alternate screen is left. */
  private beforeAlt: Boundary | undefined;

  // Scanner state, carried across chunk boundaries: an escape sequence is routinely split by a read.
  private state: ScanState = "ground";
  private sequenceStartAbs = 0;
  private params = "";
  private privateMode = false;
  private pendingLength = 0;
  private readonly modes = new Map<number, boolean>();

  private readonly limitBytes: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  /**
   * Accepts a byte cap directly, for the many call sites that only ever wanted one, or an options
   * object for a caller that also needs the age bound.
   */
  constructor(options: number | PtyRingOptions = {}) {
    const opts = typeof options === "number" ? { limitBytes: options } : options;
    this.limitBytes = opts.limitBytes ?? DEFAULT_PTY_RING_BYTES;
    this.maxAgeMs = opts.maxAgeMs ?? Infinity;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Forget everything retained, keeping the sequence numbering.
   *
   * Called on close and on revocation (spec §7). Keeping `nextSeq` is what makes it safe: a
   * subscriber that is still attached sees the numbering continue rather than restart, so a
   * post-clear frame cannot be mistaken for one it already rendered.
   */
  clear(): void {
    this.firstAbs += this.retained;
    this.retained = 0;
    this.chunks.length = 0;
    // The boundary is now behind everything retained, which is exactly the `truncated` case: there
    // is nothing left to replay from it.
    this.boundary = { at: this.firstAbs, modes: [] };
    this.candidate = undefined;
    this.beforeAlt = undefined;
  }

  /** Sequence number of the newest chunk, or -1 before anything has been appended. */
  get seq(): number {
    return this.nextSeq - 1;
  }

  get bytesRetained(): number {
    return this.retained;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  /** DEC private modes and their current state, in the order they were first seen. Exposed for tests. */
  modeState(): [number, boolean][] {
    return [...this.modes];
  }

  /** Absolute offset the next snapshot will start from. Exposed for tests. */
  boundaryAt(): number {
    return this.boundary.at;
  }

  /**
   * Bytes accumulated for the escape sequence currently being parsed.
   *
   * Exposed because it is the only externally visible statement of what the length caps are *for*:
   * recovery from a malformed sequence is provided by the ESC restart, so the caps exist to stop an
   * unterminated CSI or OSC accumulating parameters without bound.
   */
  pendingSequenceBytes(): number {
    return this.state === "ground" ? 0 : this.pendingLength;
  }

  /** Append a chunk of terminal output. Returns the sequence number assigned to it. */
  append(chunk: Uint8Array): number {
    const seq = this.nextSeq++;
    this.scan(chunk);
    this.chunks.push({ seq, bytes: chunk, at: this.now() });
    this.retained += chunk.byteLength;
    this.totalAbs += chunk.byteLength;
    this.evict();
    return seq;
  }

  snapshot(): PtySnapshotBytes {
    // Age is evicted here as well as on append, because a terminal that stopped producing output is
    // exactly the case the age bound exists for: nothing would call `append` again to expire the
    // token somebody printed an hour ago, and `snapshot` is the only path that would hand it out.
    this.evictAged();
    const truncated = this.boundary.at < this.firstAbs;
    const from = Math.max(this.boundary.at, this.firstAbs);
    const parts: Uint8Array[] = [];
    // At an intact boundary the retained bytes replay every mode change made after it, so the
    // preamble is the state *there*. When the boundary was evicted there is no such guarantee and the
    // current state is the best available answer — which is what `truncated` is warning about.
    const preamble = modePreamble(truncated ? [...this.modes] : this.boundary.modes);
    if (preamble.byteLength > 0) parts.push(preamble);
    let cursor = this.firstAbs;
    for (const chunk of this.chunks) {
      const end = cursor + chunk.bytes.byteLength;
      if (end > from) {
        parts.push(from > cursor ? chunk.bytes.subarray(from - cursor) : chunk.bytes);
      }
      cursor = end;
    }
    return { bytes: concat(parts), seq: this.seq, truncated };
  }

  private evict(): void {
    while ((this.retained > this.limitBytes || this.chunks.length > MAX_CHUNKS) && this.chunks.length > 1) {
      if (!this.dropOldest()) return;
    }
    this.evictAged();
  }

  /**
   * Drop everything older than the age bound — **including the newest chunk**, unlike the byte cap.
   *
   * The byte cap keeps one chunk because a ring emptied by size still describes a screen, and a
   * snapshot of nothing is worse than a snapshot of the last write. Age is the opposite argument: the
   * bound exists so that retained output stops being retained, and a "keep at least one" exception
   * would keep the last line of an `env` dump indefinitely, which is the one line most likely to be
   * the secret.
   */
  private evictAged(): void {
    if (!Number.isFinite(this.maxAgeMs)) return;
    const cutoff = this.now() - this.maxAgeMs;
    while (this.chunks.length > 0 && (this.chunks[0] as { at: number }).at <= cutoff) {
      if (!this.dropOldest()) return;
    }
  }

  private dropOldest(): boolean {
    const dropped = this.chunks.shift();
    if (dropped === undefined) return false;
    this.retained -= dropped.bytes.byteLength;
    this.firstAbs += dropped.bytes.byteLength;
    return true;
  }

  /**
   * Byte-wise scan for the two things a coherent snapshot needs. Incremental on purpose: chunk
   * boundaries fall inside escape sequences constantly, and a scanner that restarted per chunk would
   * miss exactly the sequences that matter most (a redraw's clear, an alt-screen switch).
   *
   * OSC strings are skipped rather than scanned, because a terminal in an OSC string consumes bytes
   * until BEL or ST — so what looks like an erase in a window title is title *text* to the renderer,
   * and the ring must agree with the renderer about where sequences begin.
   */
  private scan(chunk: Uint8Array): void {
    const base = this.totalAbs;
    for (let i = 0; i < chunk.byteLength; i += 1) {
      const byte = chunk[i] as number;
      switch (this.state) {
        case "ground":
          if (byte === ESC) this.beginSequence(base + i);
          else if (byte >= 0x20) this.candidate = undefined; // printable output before a cursor set
          break;
        case "esc":
          this.pendingLength += 1;
          if (byte === CSI_INTRO) {
            this.state = "csi";
            this.params = "";
            this.privateMode = false;
          } else if (byte === OSC_INTRO) {
            this.state = "osc";
          } else if (byte === ESC) {
            // A fresh ESC restarts the sequence rather than being consumed as its second byte.
            this.beginSequence(base + i);
          } else {
            this.state = "ground";
          }
          break;
        case "csi":
          this.pendingLength += 1;
          if (byte === ESC) {
            // An ESC aborts the CSI *and* starts the next one. Dropping to ground without
            // reprocessing it would swallow the sequence that follows — routinely the clear.
            this.beginSequence(base + i);
            break;
          }
          if (this.pendingLength > MAX_PENDING_CSI) {
            this.state = "ground";
            break;
          }
          if (byte === PRIVATE && this.params.length === 0) {
            this.privateMode = true;
          } else if ((byte >= 0x30 && byte <= 0x39) || byte === 0x3b) {
            this.params += String.fromCharCode(byte);
          } else if (byte >= 0x40 && byte <= 0x7e) {
            this.finishCsi(byte);
            this.state = "ground";
          } else if (byte < 0x20) {
            // A control character aborts the sequence, exactly as a real terminal treats it.
            this.state = "ground";
          }
          break;
        case "osc":
          this.pendingLength += 1;
          if (byte === BEL) this.state = "ground";
          else if (byte === ESC) this.state = "osc-esc";
          else if (this.pendingLength > MAX_PENDING_OSC) this.state = "ground";
          break;
        case "osc-esc":
          this.pendingLength += 1;
          // `ESC \` is ST and ends the string; a second ESC could still begin one, so stay here.
          if (byte === BACKSLASH) this.state = "ground";
          else if (byte !== ESC) this.state = "osc";
          break;
      }
    }
  }

  private beginSequence(at: number): void {
    this.state = "esc";
    this.sequenceStartAbs = at;
    this.pendingLength = 1;
  }

  private finishCsi(final: number): void {
    const values = this.params.split(";").map((part) => (part === "" ? 0 : Number(part)));
    if (this.privateMode && (final === SET || final === RESET)) {
      const set = final === SET;
      for (const mode of values) {
        this.modes.set(mode, set);
        if (mode !== ALT_SCREEN) continue;
        if (set) this.enterAltScreen();
        else this.leaveAltScreen();
      }
      return;
    }
    if (this.privateMode) return;
    // An absolute cursor position is what makes a pending clear replayable: it is the byte that tells
    // the joiner's terminal where the following output goes.
    if (final === CUP || final === HVP) {
      if (this.candidate !== undefined) {
        this.boundary = this.candidate;
        this.candidate = undefined;
      }
      return;
    }
    // `ESC[2J` erases the display. `ESC[3J` erases *saved* lines (xterm) and leaves the screen alone,
    // so it is not a boundary — treating it as one would drop bytes that are still on screen.
    if (final === ED && values.includes(2)) {
      this.candidate = { at: this.sequenceStartAbs, modes: [...this.modes] };
    }
  }

  /** Entering the alternate screen hides the main one, so it is a boundary — pending a cursor set. */
  private enterAltScreen(): void {
    this.beforeAlt ??= this.boundary;
    this.candidate = { at: this.sequenceStartAbs, modes: [...this.modes] };
  }

  /**
   * Leaving it restores the main screen's contents, which only the bytes *before* the switch describe
   * — so the boundary reverts and a joiner replays through the whole alt-screen episode. Its terminal
   * saves and restores the same content, so the result matches; the alternative (starting at the
   * switch) renders the restored screen as blank while every other viewer sees it.
   */
  private leaveAltScreen(): void {
    if (this.beforeAlt === undefined) return;
    this.boundary = this.beforeAlt;
    this.beforeAlt = undefined;
    this.candidate = undefined;
  }
}

const EMPTY = new Uint8Array(0);

/**
 * `ESC[?<n>h` / `ESC[?<n>l` for every mode whose state was ever set, in observation order.
 *
 * Resets are replayed as well as sets: some modes (autowrap, `ESC[?7h`) are *on* by default, so a
 * stream that turned one off must say so or the joiner renders with it on. Replaying a mode the body
 * also sets is harmless — they are idempotent.
 */
function modePreamble(modes: [number, boolean][]): Uint8Array {
  if (modes.length === 0) return EMPTY;
  let out = "";
  for (const [mode, set] of modes) out += `\u001b[?${mode}${set ? "h" : "l"}`;
  return new Uint8Array(Buffer.from(out, "utf8"));
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 0) return EMPTY;
  if (parts.length === 1) return parts[0] as Uint8Array;
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
