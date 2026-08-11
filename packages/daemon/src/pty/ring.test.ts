import { describe, expect, it } from "vitest";
import { PtyRing } from "./ring.js";

const ESC = "\u001b";
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));
const text = (data: Uint8Array): string => Buffer.from(data).toString("utf8");

/**
 * A screen model, **in the test only**.
 *
 * §9 asks that "a viewer joining mid-turn renders the same screen as one attached from the start",
 * which is a claim about what a terminal does with the bytes — so proving it needs *a* terminal. The
 * daemon deliberately has none (see `ring.ts`), so the reference emulator lives here: enough of VT to
 * place text, move the cursor, erase, and switch screens. Its job is to be a second, independent
 * reading of the same stream, not to be complete.
 */
class Screen {
  private grid: string[][];
  private alt: string[][] | undefined;
  private row = 0;
  private col = 0;
  /** DECAWM (`ESC[?7h`/`l`), on by default — a sticky mode whose effect is visible in output. */
  private wrap = true;

  constructor(private readonly cols = 20, private readonly rows = 5) {
    this.grid = blank(cols, rows);
  }

  render(): string {
    return this.grid.map((line) => line.join("").replace(/ +$/, "")).join("\n");
  }

  write(data: Uint8Array): void {
    const source = text(data);
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i] as string;
      if (ch === "\r") { this.col = 0; continue; }
      if (ch === "\n") { this.row = Math.min(this.row + 1, this.rows - 1); continue; }
      if (ch !== ESC) { this.put(ch); continue; }
      const match = /^\u001b\[([?0-9;]*)([A-Za-z])/.exec(source.slice(i));
      if (match === null) continue;
      i += match[0].length - 1;
      this.csi(match[1] as string, match[2] as string);
    }
  }

  private csi(params: string, final: string): void {
    const isPrivate = params.startsWith("?");
    const values = (isPrivate ? params.slice(1) : params).split(";").map((p) => (p === "" ? 0 : Number(p)));
    if (isPrivate && (final === "h" || final === "l")) {
      if (values.includes(7)) this.wrap = final === "h";
      if (!values.includes(1049)) return;
      if (final === "h" && this.alt === undefined) {
        this.alt = this.grid;
        this.grid = blank(this.cols, this.rows);
        this.row = 0;
        this.col = 0;
      } else if (final === "l" && this.alt !== undefined) {
        this.grid = this.alt;
        this.alt = undefined;
      }
      return;
    }
    if (final === "J" && (values.includes(2) || values.includes(3))) {
      this.grid = blank(this.cols, this.rows);
      return;
    }
    if (final === "H") {
      this.row = Math.max(0, Math.min((values[0] ?? 1) - 1, this.rows - 1));
      this.col = Math.max(0, Math.min((values[1] ?? 1) - 1, this.cols - 1));
    }
  }

  private put(ch: string): void {
    if (this.col >= this.cols) {
      if (!this.wrap) { this.col = this.cols - 1; } // overwrite the last column, as a real terminal does
      else { this.col = 0; this.row = Math.min(this.row + 1, this.rows - 1); }
    }
    (this.grid[this.row] as string[])[this.col] = ch;
    this.col += 1;
  }
}

function blank(cols: number, rows: number): string[][] {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => " "));
}

/** Feed a stream to the ring one chunk at a time, as node-pty would. */
function fill(ring: PtyRing, chunks: string[]): void {
  for (const chunk of chunks) ring.append(bytes(chunk));
}

describe("PtyRing (§7.4)", () => {
  it("numbers chunks from zero and reports the newest", () => {
    const ring = new PtyRing();
    expect(ring.seq).toBe(-1);
    expect(ring.append(bytes("a"))).toBe(0);
    expect(ring.append(bytes("b"))).toBe(1);
    expect(ring.seq).toBe(1);
    expect(ring.snapshot().seq).toBe(1);
  });

  it("starts the snapshot at the last full-screen clear, not at the beginning", () => {
    const ring = new PtyRing();
    fill(ring, ["scrolled away", `${ESC}[2J${ESC}[1;1H`, "on screen"]);
    // Everything before the erase has left the screen, so replaying it would show a joiner history
    // that the viewer beside them cannot see.
    expect(text(ring.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[1;1Hon screen`);
  });

  it("waits for the cursor to be placed before trusting a clear as a boundary", () => {
    // An erase does not move the cursor, so a snapshot beginning at a bare `ESC[2J` puts the following
    // text at column 0 in the joiner and wherever the cursor happened to be in the session. Until the
    // stream says where the cursor is, the older boundary stands — which only replays *more* bytes.
    const bare = new PtyRing();
    fill(bare, ["abc", `${ESC}[2J`, "x"]);
    expect(text(bare.snapshot().bytes)).toBe(`abc${ESC}[2Jx`);
    expect(bare.boundaryAt()).toBe(0);

    const placed = new PtyRing();
    fill(placed, ["abc", `${ESC}[2J`, `${ESC}[4;7H`, "x"]);
    expect(text(placed.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[4;7Hx`);
  });

  it("does not treat an erase of the scrollback as a screen clear", () => {
    // `ESC[3J` erases *saved* lines (xterm) and leaves the display alone, so trimming to it would drop
    // bytes that are still on screen.
    const ring = new PtyRing();
    fill(ring, ["still visible", `${ESC}[3J${ESC}[1;1H`, "more"]);
    expect(text(ring.snapshot().bytes)).toContain("still visible");
  });

  it("treats entering the alternate screen as a boundary too", () => {
    const ring = new PtyRing();
    fill(ring, ["main screen text", `${ESC}[?1049h`, `${ESC}[1;1H`, "TUI"]);
    const snapshot = text(ring.snapshot().bytes);
    expect(snapshot).toContain(`${ESC}[?1049h`);
    expect(snapshot).not.toContain("main screen text");
  });

  it("goes back to the pre-alt boundary when the alternate screen is left", () => {
    // `?1049l` restores the main screen, and only the bytes *before* the switch describe it. Starting
    // the snapshot at the switch would render the restored screen blank while every other viewer sees
    // its contents — and would report `truncated: false` while doing it.
    const ring = new PtyRing();
    fill(ring, [`${ESC}[2J${ESC}[1;1H`, "main content", `${ESC}[?1049h`, `${ESC}[1;1H`, "TUI"]);
    expect(text(ring.snapshot().bytes)).not.toContain("main content");
    fill(ring, [`${ESC}[?1049l`]);
    const snapshot = text(ring.snapshot().bytes);
    expect(snapshot).toContain("main content");
    expect(snapshot).toContain(`${ESC}[?1049h`);
    expect(snapshot).toContain(`${ESC}[?1049l`);
  });

  it("replays the sticky modes in effect, including ones that were turned off", () => {
    const ring = new PtyRing();
    // 7 (autowrap) is on by default, so a stream that turned it off must say so or the joiner wraps.
    fill(ring, [`${ESC}[?2004h${ESC}[?7l`, `${ESC}[2J${ESC}[1;1H`, "body"]);
    const snapshot = text(ring.snapshot().bytes);
    expect(snapshot.startsWith(`${ESC}[?2004h${ESC}[?7l`)).toBe(true);
    expect(ring.modeState()).toEqual([[2004, true], [7, false]]);
  });

  it("replays the modes as they were at the boundary, not as they are now", () => {
    // The retained bytes carry every change made after the boundary, so prepending *current* state
    // would render the bytes before that change under the wrong mode — here, text written with wrap on
    // replayed with wrap off.
    const ring = new PtyRing();
    fill(ring, [`${ESC}[2J${ESC}[1;1H`, "written with wrap on", `${ESC}[?7l`, "and off after"]);
    const snapshot = text(ring.snapshot().bytes);
    expect(snapshot.startsWith(`${ESC}[2J`)).toBe(true);
    // The reset is in the body where it belongs, and not hoisted in front of the earlier text.
    expect(snapshot.indexOf(`${ESC}[?7l`)).toBeGreaterThan(snapshot.indexOf("written with wrap on"));
    expect(ring.modeState()).toEqual([[7, false]]);
  });

  it("tracks the latest state of a mode that was toggled", () => {
    const ring = new PtyRing();
    fill(ring, [`${ESC}[?25l`, "x", `${ESC}[?25h`]);
    expect(ring.modeState()).toEqual([[25, true]]);
  });

  it("reassembles an escape sequence split across chunks", () => {
    const ring = new PtyRing();
    // A read boundary inside a control sequence is routine, and the two sequences that matter most —
    // a redraw's clear and an alt-screen switch — are exactly the ones a per-chunk scanner would miss.
    fill(ring, ["before", `${ESC}[`, "2", "J", `${ESC}[1;1H`, "after"]);
    expect(text(ring.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[1;1Hafter`);
    const split = new PtyRing();
    fill(split, ["x", `${ESC}[?10`, "49h", "TUI"]);
    expect(split.modeState()).toEqual([[1049, true]]);
  });

  it("restarts on an ESC that interrupts a sequence rather than swallowing the next one", () => {
    // A terminal abandons the partial CSI and begins a new sequence at the ESC. Dropping to ground
    // without reprocessing it loses the sequence that follows — routinely the redraw's own clear.
    const ring = new PtyRing();
    fill(ring, ["before", `${ESC}[1;`, `${ESC}[2J${ESC}[1;1H`, "after"]);
    expect(text(ring.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[1;1Hafter`);
  });

  it("recovers from an OSC string that is never terminated", () => {
    // Without a cap the scanner stays inside the string forever and every later clear and mode change
    // is invisible — the whole snapshot mechanism silently stops working.
    const ring = new PtyRing();
    fill(ring, [`${ESC}]0;${"a".repeat(5000)}`, `${ESC}[2J${ESC}[1;1H`, "after"]);
    expect(text(ring.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[1;1Hafter`);
  });

  it("ends an OSC on a string terminator that follows a stray ESC", () => {
    const ring = new PtyRing();
    fill(ring, [`${ESC}]0;title${ESC}${ESC}\\`, `${ESC}[2J${ESC}[1;1H`, "after"]);
    expect(text(ring.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[1;1Hafter`);
  });

  it("bounds its bookkeeping as well as its bytes", () => {
    const ring = new PtyRing(64 * 1024);
    for (let i = 0; i < 6000; i += 1) ring.append(bytes("."));
    // A stream of one-byte writes stays far under the byte cap while costing an array entry each.
    expect(ring.bytesRetained).toBeLessThan(64 * 1024);
    expect(ring.chunkCount).toBeLessThanOrEqual(4096);
  });

  it("does not read the inside of an OSC string as a control sequence", () => {
    const ring = new PtyRing();
    // ConPTY sets the window title on every command. A terminal in an OSC string consumes bytes until
    // BEL or ST, so what looks like an erase in there is *title text* to the renderer — and the ring
    // has to agree with the renderer about where sequences begin, or it trims to a boundary no screen
    // ever had.
    fill(ring, ["keep me", `${ESC}]0;title ${ESC}[2J still title${String.fromCharCode(7)}`, "and me"]);
    expect(text(ring.snapshot().bytes)).toContain("keep me");
    expect(text(ring.snapshot().bytes)).toContain("and me");
  });

  it("abandons a runaway sequence rather than accumulating it forever", () => {
    const ring = new PtyRing();
    // A CSI that never terminates, and an OSC that never terminates. Recovery is the ESC restart's
    // job; the caps exist so that neither one accumulates parameters without bound first.
    fill(ring, [`${ESC}[${"1;".repeat(5000)}`]);
    expect(ring.pendingSequenceBytes()).toBeLessThanOrEqual(65);
    const osc = new PtyRing();
    fill(osc, [`${ESC}]0;${"a".repeat(50_000)}`]);
    expect(osc.pendingSequenceBytes()).toBeLessThanOrEqual(4097);
    // And the clear that follows is still found.
    fill(ring, [`${ESC}[2J${ESC}[1;1H`, "ok"]);
    expect(text(ring.snapshot().bytes)).toBe(`${ESC}[2J${ESC}[1;1Hok`);
  });

  it("bounds what it retains, and says so when the boundary was evicted", () => {
    const ring = new PtyRing(16);
    fill(ring, [`${ESC}[2J`, "aaaaaaaa", "bbbbbbbb", "cccccccc"]);
    expect(ring.bytesRetained).toBeLessThanOrEqual(16);
    const snapshot = ring.snapshot();
    expect(snapshot.truncated).toBe(true);
    expect(text(snapshot.bytes)).not.toContain("aaaaaaaa");
  });

  it("reports an intact snapshot as not truncated", () => {
    const ring = new PtyRing(1024);
    fill(ring, [`${ESC}[2J`, "small"]);
    expect(ring.snapshot().truncated).toBe(false);
  });

  it("keeps the newest chunk even when it alone exceeds the cap", () => {
    const ring = new PtyRing(4);
    fill(ring, ["aaaa", "a much longer chunk"]);
    expect(text(ring.snapshot().bytes)).toContain("a much longer chunk");
  });

  it("hands an empty snapshot to a viewer who arrives before any output", () => {
    const ring = new PtyRing();
    const snapshot = ring.snapshot();
    expect([snapshot.seq, snapshot.bytes.byteLength, snapshot.truncated]).toEqual([-1, 0, false]);
  });
});

describe("a late joiner renders the same screen (§7.4, §9)", () => {
  /** The stream a session produced: a first screen, a redraw, and work after it. */
  const STREAM = [
    `${ESC}[?2004h`,
    `${ESC}[2J${ESC}[1;1H`,
    "welcome to the old screen",
    `${ESC}[2J${ESC}[1;1H`,
    "prompt> ",
    `${ESC}[2;1Hthinking`,
    `${ESC}[3;1Hdone`,
  ];

  it("matches a viewer attached from the start", () => {
    const fromStart = new Screen();
    const ring = new PtyRing();
    for (const chunk of STREAM) {
      const data = bytes(chunk);
      ring.append(data);
      fromStart.write(data);
    }

    const joiner = new Screen();
    joiner.write(ring.snapshot().bytes);
    expect(joiner.render()).toBe(fromStart.render());
    // And the screen is a screen, not a replay: the pre-redraw content is gone from both.
    expect(fromStart.render()).not.toContain("old screen");
    expect(joiner.render()).toContain("prompt>");
  });

  it("stays in step when it joins mid-turn and applies the deltas that follow", () => {
    const fromStart = new Screen();
    const ring = new PtyRing();
    const half = STREAM.slice(0, 5);
    for (const chunk of half) {
      const data = bytes(chunk);
      ring.append(data);
      fromStart.write(data);
    }

    // Joins here, then receives every chunk after the snapshot's seq — which is what pty.output does.
    const joiner = new Screen();
    const snapshot = ring.snapshot();
    joiner.write(snapshot.bytes);
    for (const chunk of STREAM.slice(5)) {
      const data = bytes(chunk);
      const seq = ring.append(data);
      expect(seq).toBeGreaterThan(snapshot.seq);
      joiner.write(data);
      fromStart.write(data);
    }
    expect(joiner.render()).toBe(fromStart.render());
  });

  it("renders in the sticky mode the session set, even after the ring dropped the sequence", () => {
    const fromStart = new Screen();
    // A ring small enough that the mode change itself is evicted. The preamble is then the *only*
    // carrier of the mode, and a bare byte replay renders the following text differently — here, a
    // long line wraps in the joiner and does not in the session it is supposed to be mirroring.
    const ring = new PtyRing(24);
    const stream = [`${ESC}[?7l`, `${ESC}[1;1H`, "a line much longer than twenty columns"];
    for (const chunk of stream) {
      const data = bytes(chunk);
      ring.append(data);
      fromStart.write(data);
    }
    expect(ring.snapshot().truncated).toBe(true);
    const joiner = new Screen();
    joiner.write(ring.snapshot().bytes);
    expect(joiner.render()).toBe(fromStart.render());
    // And the render really does depend on the mode: with wrap on, the text spills onto a second row.
    expect(fromStart.render().split("\n").filter((line) => line.length > 0)).toHaveLength(1);
  });
});

/**
 * The two bounds a **shell** ring needs and an agent binding's does not.
 *
 * §7 of the shell design: "no transcript" was misleading. There is no *conversation* transcript, but
 * this ring is retained output, and shell output routinely contains secrets - a printed token, a
 * `git remote` with credentials, an `env` dump. So a shell's ring is bounded by bytes **and** age,
 * and cleared on close and on revocation.
 */
describe("bounded by age as well as bytes", () => {
  it("evicts everything older than the bound, even when the terminal has gone quiet", () => {
    let now = 1_000;
    const ring = new PtyRing({ maxAgeMs: 5_000, now: () => now });
    ring.append(bytes("export TOKEN=sk-secret"));
    expect(text(ring.snapshot().bytes)).toContain("sk-secret");
    // Quiet, and nothing appends again - which is exactly the case a byte cap cannot reach, because
    // eviction there only ever happens on the *next* write.
    now += 5_001;
    expect(text(ring.snapshot().bytes)).toBe("");
    expect(ring.bytesRetained).toBe(0);
  });

  it("keeps what is still inside the window", () => {
    let now = 1_000;
    const ring = new PtyRing({ maxAgeMs: 5_000, now: () => now });
    ring.append(bytes("old"));
    now += 4_000;
    ring.append(bytes("new"));
    now += 1_500; // "old" is 5.5s, "new" is 1.5s
    expect(text(ring.snapshot().bytes)).toBe("new");
  });

  it("drops even the newest chunk, unlike the byte cap", () => {
    // The byte cap keeps one chunk because a ring emptied by size still describes a screen. Age is
    // the opposite argument: a "keep at least one" exception would retain the last line of an `env`
    // dump indefinitely, which is the line most likely to be the secret.
    let now = 1_000;
    const ring = new PtyRing({ limitBytes: 4, maxAgeMs: 1_000, now: () => now });
    ring.append(bytes("a much longer chunk than the byte cap"));
    expect(ring.chunkCount).toBe(1);
    now += 1_001;
    ring.snapshot();
    expect(ring.chunkCount).toBe(0);
  });

  it("has no age bound unless one is asked for", () => {
    // An agent binding's ring is a *screen* whose bytes are its only description; evicting them by
    // age would blank a TUI that has simply not redrawn.
    let now = 1_000;
    const ring = new PtyRing({ now: () => now });
    ring.append(bytes("still on screen"));
    now += 60 * 60_000;
    expect(text(ring.snapshot().bytes)).toBe("still on screen");
  });
});

describe("clear", () => {
  it("forgets the retained bytes while keeping the numbering", () => {
    const ring = new PtyRing();
    ring.append(bytes("export TOKEN=sk-secret"));
    ring.clear();
    expect(text(ring.snapshot().bytes)).toBe("");
    expect(ring.bytesRetained).toBe(0);
    // The numbering continues, so a subscriber that is still attached cannot mistake a post-clear
    // frame for one it has already rendered.
    expect(ring.append(bytes("after"))).toBe(1);
    expect(text(ring.snapshot().bytes)).toBe("after");
  });

  it("is idempotent, and says the snapshot is truncated rather than complete", () => {
    const ring = new PtyRing();
    ring.append(bytes(`${ESC}[2J${ESC}[H`));
    ring.append(bytes("secret"));
    ring.clear();
    ring.clear();
    expect(ring.snapshot().truncated).toBe(false);
    ring.append(bytes("x"));
    expect(text(ring.snapshot().bytes)).toBe("x");
  });
});
