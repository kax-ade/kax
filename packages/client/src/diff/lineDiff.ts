/**
 * A line diff small enough to own, for the Review panel and the inline tool diffs.
 *
 * Myers' O(ND) algorithm after trimming the common prefix and suffix, which is where nearly all of
 * an agent's edit lives: an `Edit` replaces a handful of lines inside a file that is otherwise
 * untouched. The edit distance is capped (`maxEditDistance`) so a pathological pair (two unrelated
 * 20k-line files) degrades to "everything removed, everything added" in linear time instead of
 * freezing the webview. The degraded answer is still a *correct* diff, only not a minimal one.
 */

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** 1-based line number on the old side; absent for an added line. */
  oldNo?: number;
  /** 1-based line number on the new side; absent for a removed line. */
  newNo?: number;
}

export interface DiffStats {
  added: number;
  removed: number;
}

export interface LineDiffOptions {
  /** Line number of the first line of each text; for a fragment of a larger file. Default 1. */
  oldStart?: number;
  newStart?: number;
  /** Above this edit distance the diff stops searching for a minimal script. Default 1500. */
  maxEditDistance?: number;
}

/** Split text into lines. A trailing newline does not make an extra empty line; "" is no lines. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(oldText: string, newText: string, options: LineDiffOptions = {}): DiffLine[] {
  return diffLineArrays(splitLines(oldText), splitLines(newText), options);
}

export function diffLineArrays(a: readonly string[], b: readonly string[], options: LineDiffOptions = {}): DiffLine[] {
  const oldStart = options.oldStart ?? 1;
  const newStart = options.newStart ?? 1;
  const maxD = options.maxEditDistance ?? 1500;

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const script = myers(midA, midB, maxD);

  const out: DiffLine[] = [];
  let oldNo = oldStart;
  let newNo = newStart;
  for (let i = 0; i < prefix; i++) out.push({ kind: "context", text: a[i]!, oldNo: oldNo++, newNo: newNo++ });
  for (const op of script) {
    if (op.kind === "context") out.push({ kind: "context", text: op.text, oldNo: oldNo++, newNo: newNo++ });
    else if (op.kind === "del") out.push({ kind: "del", text: op.text, oldNo: oldNo++ });
    else out.push({ kind: "add", text: op.text, newNo: newNo++ });
  }
  for (let i = a.length - suffix; i < a.length; i++) {
    out.push({ kind: "context", text: a[i]!, oldNo: oldNo++, newNo: newNo++ });
  }
  return out;
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added++;
    else if (line.kind === "del") removed++;
  }
  return { added, removed };
}

interface Op {
  kind: DiffLineKind;
  text: string;
}

/**
 * Myers' greedy forward algorithm with a trace, then a backtrack.
 *
 * The trace keeps, for each distance `d`, only the diagonals the backtrack at `d` can read
 * (`-(d-1)..d-1`), not a copy of the whole V array: whole copies made two unrelated 20k-line files
 * retain gigabytes before the cap was reached. What is kept is `O(D^2)` integers, which the `maxD`
 * cap bounds (1,500 is about nine megabytes at worst).
 */
function myers(a: readonly string[], b: readonly string[], maxD: number): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ kind: "add", text }));
  if (m === 0) return a.map((text) => ({ kind: "del", text }));

  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  /** `trace[d][k + d - 1]` is V[k] as it stood before distance `d`, for `k` in `-(d-1)..d-1`. */
  const trace: Int32Array[] = [];
  const limit = Math.min(max, maxD);
  let found = false;

  outer: for (let d = 0; d <= limit; d++) {
    trace.push(d === 0 ? new Int32Array(0) : v.slice(offset - d + 1, offset + d));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
      else x = v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break outer;
      }
    }
  }

  if (!found) {
    return [...a.map((text): Op => ({ kind: "del", text })), ...b.map((text): Op => ({ kind: "add", text }))];
  }

  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vd = trace[d]!;
    const at = (k: number) => vd[k + d - 1]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && at(k - 1) < at(k + 1))) prevK = k + 1;
    else prevK = k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: "context", text: a[x - 1]! });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ kind: "add", text: b[prevY]! });
      else ops.push({ kind: "del", text: a[prevX]! });
    }
    x = prevX;
    y = prevY;
  }
  ops.reverse();
  // Show a replaced block as its removals then its additions, as `git diff` does, rather than
  // interleaved line by line.
  return groupChanges(ops);
}

function groupChanges(ops: Op[]): Op[] {
  const out: Op[] = [];
  let dels: Op[] = [];
  let adds: Op[] = [];
  const flush = () => {
    out.push(...dels, ...adds);
    dels = [];
    adds = [];
  };
  for (const op of ops) {
    if (op.kind === "context") {
      flush();
      out.push(op);
    } else if (op.kind === "del") dels.push(op);
    else adds.push(op);
  }
  flush();
  return out;
}

/** A run of diff rows to show, or a run of unchanged rows folded behind "N unmodified lines". */
export type DiffSegment =
  | { kind: "lines"; lines: DiffLine[] }
  | { kind: "fold"; lines: DiffLine[] };

/**
 * Fold every run of context longer than `2 * context` down to `context` lines either side of a
 * change. A leading or trailing run keeps only the side that touches a change.
 */
export function foldContext(lines: readonly DiffLine[], context = 3): DiffSegment[] {
  const segments: DiffSegment[] = [];
  let shown: DiffLine[] = [];
  let i = 0;
  const pushShown = () => {
    if (shown.length > 0) segments.push({ kind: "lines", lines: shown });
    shown = [];
  };
  while (i < lines.length) {
    if (lines[i]!.kind !== "context") {
      shown.push(lines[i]!);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j]!.kind === "context") j++;
    const run = lines.slice(i, j);
    const atStart = i === 0;
    const atEnd = j === lines.length;
    const keepBefore = atStart ? 0 : context;
    const keepAfter = atEnd ? 0 : context;
    // Folding fewer than two lines saves nothing: the fold row is a line itself. And a diff with no
    // change at all has nothing to keep context *around*, so it is shown as it is.
    if (run.length - keepBefore - keepAfter < 2 || (atStart && atEnd)) {
      shown.push(...run);
    } else {
      shown.push(...run.slice(0, keepBefore));
      pushShown();
      segments.push({ kind: "fold", lines: run.slice(keepBefore, run.length - keepAfter) });
      shown.push(...run.slice(run.length - keepAfter));
    }
    i = j;
  }
  pushShown();
  return segments;
}
