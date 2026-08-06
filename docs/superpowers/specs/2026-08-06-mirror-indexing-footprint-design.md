# Mirror Indexing Footprint — Design

**Date:** 2026-08-06
**Status:** Design v1. Proposes a bounded-memory redesign of `MirrorDiscovery` + `FileTailer` + the `Session` replay ring. Not yet implemented.
**Components touched:** `cadred`, `adapter`, `cli`. Not `protocol` (see §7), not `relay`, not `desktop`.
**Companion docs:** `2026-06-08-phase2-readonly-mirror-design.md` (the feature this must not break), `2026-08-06-rust-engine-port-evaluation.md` (concluded no-go; this document is the reason the footprint number in that evaluation was misattributed).

Sections 1–4 are measured on this machine (Windows 11, Node v26.2.0, `packages/*/dist` built output) unless labelled otherwise. Sections 5–10 are proposal.

---

## 1. The finding

`cadred` idles at **551.8 MB RSS with zero sessions open**. **417.3 MB of that is one feature**: eager adoption of every human-started transcript modified in the last 24 hours. Turning mirror discovery off drops the daemon to **134.5 MB, flat**.

The briefing's attribution was correct, and correct to within 3 MB. Two corrections to its framing, both of which change the design:

1. **The Codex root was omitted.** The briefing counted 626 `.jsonl` / 2.9 GB under `~/.claude/projects`. `~/.codex/sessions` adds **615 more files / 1.60 GB**. Real scan surface: **1,245 files / 4.67 GB across 270 directories**. Confirmed in code: `MirrorDiscovery` is constructed with **two** sources — `{ vendor: "claude", roots: [claudeProjectsRoot()] }` and `{ vendor: "codex", roots: [codexSessionsRoot()] }` (`packages/cli/src/host.ts:116-124`) — and `scanOnce` iterates `sources → roots → files` with no cap at any level (`packages/daemon/src/mirror-discovery.ts:79-81`). The data structure is `MirrorSource[]`, each with `roots: string[]`, so the input is **N vendors × M roots** and a third vendor is an array entry away. Every bound in this design is therefore stated **per daemon**, never per source (§5 D6, §6).
2. **Footprint does not scale with total history — it scales with the last 24 hours of it.** Only 50 of those 1,245 files (316 MB) are inside the default freshness window, and only those are adopted. The other 4.35 GB is walked and `stat`ed, never read. An eviction policy keyed on total history size would therefore have missed the actual driver. It is worse than a boot cost: because nothing is ever released, the resident set grows monotonically with daemon uptime as new transcripts enter the window.

The mechanism is not "an index of every session". It is three compounding bugs (§3): whole-file reads at offset 0, V8 sliced-string pinning, and a replay ring capped by event *count* while single transcript lines reach 1.33 MB.

---

## 2. Findings — measured

### 2.1 Daemon footprint

| measurement | RSS | heapUsed | heapTotal | external |
| --- | --- | --- | --- | --- |
| Node v26.2.0, trivial HTTP server, 6 s settle | **121.5 MB** | 7.7 MB | — | — |
| `packages/cli/dist/index.js` module graph imported (pulls `cadred`, `@cadre/adapter`, `@cadre/transport`, `@cadre/protocol`, `@cadre/crypto`), daemon **not** started | **132.0–132.5 MB** | — | — | — |
| `startDaemon({ mirror: false, relay: false })`, 20 s, sampled 1 Hz | **134.5 MB** (flat, zero drift) | 14.1 MB | 19.6 MB | 4.5 MB |
| `startDaemon({ mirror: true, relay: false })`, 30 s | **551.8 MB** (peak 633.1) | 89.0 MB | 153.7 MB | 137.6 MB |
| `node packages/cli/dist/bin.js up --port N`, 30 s, real process, PowerShell | **WorkingSet 555.6 MB / Private 497.6 MB** | — | — | — |

**Mirror-on minus mirror-off = 417.3 MB.** The briefing's ~420 MB is confirmed. Its 551.1 MB / 492.4 MB private for `cadre up` reproduces at 555.6 / 497.6. Its 121.4 MB Node baseline reproduces at 121.5. Its 131.8 MB module-graph figure reproduces at 132.0–132.5 — so the module graph really does cost only ~11 MB over bare Node, and this is not a dependency-graph problem.

**Cross-validation.** An independent measurement on the same machine (parallel investigation, 40–45 s settle instead of 20–30 s) got **128.9 MB mirror-off / 554.1 MB `cadre up`**, a delta of **~425 MB**. Mine: 134.5 / 555.6, delta 417.3. The two runs agree within 6 MB on the mirror-off floor and 1.5 MB on `cadre up`; **the honest attribution is 417–425 MB, and the reliable steady-state range for `cadre up` is 551–556 MB.** Note that running with mirror off (128.9–134.5 MB) costs essentially the same as merely *importing* the module graph without starting anything (132.0–132.5 MB) — the daemon's own machinery is nearly free, and discovery is the entire allocator.

One correction in the other direction: the earlier 627 MB reading is not spurious and should not be discarded as unreproducible. It is the **peak**, not the steady state. Both of my mirror-on runs peaked above it before settling — 633.1 MB (`startDaemon`) and 666.0 MB (`scanOnce` alone, §2.2) — and §2.4 shows why: the whole-file read path transiently allocates ~870 MB for 316 MB of transcript. Steady state 551–556 MB, peak 630–670 MB, and the peak is the number that risks an OOM on a constrained machine.

Incidental correction to `2026-08-06-rust-engine-port-evaluation.md` §3: `cadre up` **does** run from built output now (verified: `cadre daemon listening on ws://127.0.0.1:7996`). That document's ~230–250 MB estimate for a correctly-bundled `cadred` was low by ~300 MB, because it estimated from a `tsx` run and never had mirror discovery's real cost. The corrected number is 555.6 MB WorkingSet — which is *also* wrong as a Rust-vs-Node datapoint, because 417 MB of it is a fixable bug in either language.

### 2.2 Where the 417 MB goes

Each row run standalone from `packages/daemon` against the same ~132.5 MB import baseline.

| component, isolated | RSS | notes |
| --- | --- | --- |
| chokidar `watch(bothRoots, { ignoreInitial: true, depth: 4 })`, after `ready` + 15 s | **183.9 MB** (+51.4) | 2,226 watched paths |
| `MirrorDiscovery.start()` with `freshnessMs: 0` — full scan + chokidar + 250 ms interval, **adopts nothing** | **207.7 MB** (+75.2) | 0 sessions |
| `MirrorDiscovery.scanOnce()` with real tail adapters, **no** chokidar, **no** interval | **607.9 MB** (peak 666.0) | **39 sessions adopted** |
| …same, then 6 forced full GCs | **542.4 MB** | heapUsed 79.5, heapTotal 139.8, external 137.4, **arrayBuffers 0.1** |
| native `fs.watch(root, { recursive: true })` on both roots, 15 s | **115.5 MB (+0.1)** | 5 change events observed |

Attribution: **adoption ≈ +475 MB** for 39 sessions; **chokidar ≈ +51 MB**; **scan churn ≈ +24 MB**. (Adoption measured alone exceeds the full mirror-on figure; the difference is GC timing noise between runs — both land in the 540–610 MB band.)

Two facts from the post-GC row matter for the diagnosis:

- **The memory survives a full GC.** 542.4 MB after six forced `global.gc()` cycles. This is retention, not uncollected garbage.
- **`external` = 137.4 MB while `arrayBuffers` = 0.1 MB.** So the native memory is *not* live `Buffer`s. It is V8 external **string** backing store — pinned transcript text (§3.2).

### 2.3 Scan surface and transcript shape

| | files | bytes | dirs |
| --- | --- | --- | --- |
| `~/.claude/projects` | 630 `.jsonl` | 3.07 GB | 224 |
| `~/.codex/sessions` | 615 `.jsonl` | 1.60 GB | 46 |
| **total scanned every 250 ms** | **1,245** | **4.67 GB** | **270** |
| fresh (mtime ≤ 24 h) — the adoption candidates | 50 | **316 MB** | — |
| actually adopted (`locate()` succeeded, not claimed) | **39 sessions** | — | — |

Line-length distribution across the 50 fresh files (68,201 lines): **p50 0.9 KB · p75 1.8 KB · p90 4.5 KB · p99 28.4 KB · max 1,330.6 KB**. A count-capped ring of 1,000 events is therefore unbounded in bytes by a factor of ~1,500 between the median and the tail. Summing the last 1,000 lines of each fresh file gives **146.1 MB** of text that the current ring is entitled to hold.

### 2.4 The allocation storm, isolated

Reading the 50 fresh files (316.2 MB) concurrently, exactly as adoption does, then dropping everything:

| what | peak RSS | after GC |
| --- | --- | --- |
| `Buffer.alloc(size)` + `read()` only | 435.5 MB (external 318.0, arrayBuffers 316.2) | **119.1 MB** |
| …plus `buf.toString("utf8")` plus `split("\n")` | **988.5 MB** (external 595.1) | **120.4 MB** |

So the whole-file read path allocates ~870 MB for 316 MB of transcript, and **all of it is reclaimable** if nothing retains a reference. In the daemon something does.

### 2.5 Idle CPU (adjacent, same root cause)

With `freshnessMs: 0` so **zero** sessions are adopted, `MirrorDiscovery.start()` burns **37.8% of one core at idle**. One cold `scanOnce()` pass over 1,245 files takes **74 ms** (warm: 71 ms) and it is re-run every 250 ms — a ~29% duty cycle from `stat` alone, plus chokidar. On top of that, each adopted session's `FileTailer` runs its own 250 ms `open`/`stat`/`close`: 39 sessions × 4 Hz = **156 file opens per second at idle**, and the discovery pass itself is ~270 `readdir` + 1,245 `stat` four times a second ≈ **6,000 syscalls/s**.

---

## 3. Root cause — the exact retention mechanism

Three independent defects, all of which must be fixed; fixing any one alone leaves a bound proportional to transcript size.

### 3.1 `FileTailer` reads the whole file on its first poll

`packages/adapter/src/mirror/tail.ts:15` — `private offset = 0`. On the first `poll()`, `size > this.offset` (`:33`) is true for the entire file, so:

```ts
const buf = Buffer.alloc(size - this.offset);   // :34  — whole file
await handle.read(buf, 0, buf.length, this.offset);
this.partial += buf.toString("utf8");           // :37  — whole file again, as one JS string
const parts = this.partial.split("\n");         // :38  — array of every line
```

Three full-size copies of every adopted transcript, live simultaneously. And they run **concurrently across all sessions**: `MirrorDiscovery.adopt` does `await source.adapter.start(...)` (`packages/daemon/src/mirror-discovery.ts:152`), but `ClaudeTailAdapter.start` returns after calling `tailer.start()` (`packages/adapter/src/claude-tail/adapter.ts:31`), which fires `void this.poll()` un-awaited (`tail.ts:53`). Nothing serialises the 39 whole-file reads. That is §2.4's 988 MB peak.

The *incremental* half of the tailer is already correct — subsequent polls read only `size - offset`. The bug is exclusively the starting offset.

### 3.2 V8 sliced strings pin the whole file, and one retained line is enough

`split("\n")` (`tail.ts:38`) produces V8 `SlicedString`s that reference the whole-file parent string. Any single retained line keeps the entire parent — and its external backing store — alive.

Lines *are* retained. Both tail adapters fall back to a `transcript_line` event carrying the un-parsed slice for every record they do not recognise:

- `packages/adapter/src/claude-tail/adapter.ts:57` — `return [{ kind: "transcript_line", data: { raw: line } }]`
- `packages/adapter/src/claude-tail/adapter.ts:60` — `{ raw: line, parsed }`
- `packages/adapter/src/codex-tail/normalize.ts:22` and `:24` — same shape

`normalizeClaude` returns `[]` for any `msg.type` outside `assistant | user | system | result` (`packages/adapter/src/claude/normalize.ts:22`), and real Claude transcripts carry other record types, so this path is hot. Each such event lands in `Session.buffer` (`packages/daemon/src/session.ts:18`, pushed at `:70`) and stays there. (Content that goes through `JSON.parse` — `assistant_text`, `tool_result` — produces *fresh* flat strings and does not pin. Only `raw` does.)

Measured decisively — one 4 KB line sliced out of a 65.6 MB transcript, everything else dropped, six forced GCs:

| what is retained | RSS | external | arrayBuffers |
| --- | --- | --- | --- |
| nothing | 118.7 MB | 1.8 MB | 0.0 MB |
| **one 4 KB sliced line** | **250.0 MB** | **67.5 MB** | 0.0 MB |
| the same 4 KB line, flattened via `JSON.parse(JSON.stringify(l))` | 118.8 MB | 1.8 MB | 0.0 MB |

4 KB of wanted data pinning 67.5 MB. This is what the daemon's post-GC `external 137.4 MB / arrayBuffers 0.1 MB` (§2.2) is made of.

### 3.3 The replay ring is capped by count, not bytes

`packages/daemon/src/session.ts:12` — `DEFAULT_BUFFER_LIMIT = 1000`, trimmed at `:71` (`if (this.buffer.length > this.bufferLimit) this.buffer.shift()`). With p99 = 28.4 KB and max = 1.33 MB lines (§2.3), 1,000 events is not a memory bound.

Measured on the live daemon after full GC: **9,758 events retained across 39 sessions, 53.6 MB of JSON**. Worst single sessions: 9.8 MB in 394 events; 8.4 MB in 390 events. `heapUsed` post-GC = 79.5 MB, consistent with 53.6 MB of logical payload plus V8 object overhead.

### 3.4 Nothing is ever released

- `MirrorDiscovery.tracked` (`mirror-discovery.ts:51`) and `claimedPaths` (`:54`) have no `delete` anywhere in the file; the comment at `:52-53` states the latter is intentional.
- Idle mirrors deliberately keep their tailers running — comment at `:111-115`: *"flipping a mirror to ended deliberately does NOT stop its FileTailer … Idle tailers keep polling until stop()"*. So `checkIdle()` (`:116`) changes a status string and frees nothing.
- `SessionManager.summaries` / `sessions` have no mirror eviction path. `stop()` (`manager.ts:171`) is only called by explicit client action or takeover.

Net: the resident set is monotonic in daemon uptime. Every transcript that enters the 24 h window while the daemon runs is adopted forever.

### 3.5 chokidar

`mirror-discovery.ts:127` lazily imports chokidar and watches both roots at `depth: 4`. chokidar 3.x tracks each path individually: **2,226 watched paths, +51.4 MB** (§2.2). Native `fs.watch(root, { recursive: true })` does the same job for **+0.1 MB** on this machine.

### 3.6 Handles and timers per session — the bounded part

For completeness, since the briefing asked: per adopted session there is exactly **one** `FileTailer`, **one** `setInterval` (`tail.ts:54`), **one** `AsyncEventQueue<string>` and **one** `AsyncEventQueue<NormalizedEvent>` (`claude-tail/adapter.ts:27-28`), and **no** long-lived file descriptor — `poll()` opens and closes per tick (`tail.ts:26`, `:46`). So fd count is bounded; timer count and queue count are linear in adopted sessions with no cap. The `AsyncEventQueue.items` array (`packages/adapter/src/internal/queue.ts:3`) is an unbounded backlog: `poll()` pushes every line of the file synchronously while the consumer drains one line per microtask, so during backfill the queue holds essentially the whole file as JS strings. It drains to empty afterwards, so it is a peak contributor, not a steady-state one.

---

## 4. What the feature actually needs resident

From `2026-06-08-phase2-readonly-mirror-design.md` §5 and the code:

| capability | what it needs | cost |
| --- | --- | --- |
| **List mirrors** (`session.list` → `summaries`, `manager.ts:130`; relay roster via `listSessionSummariesFor`, `:167`) | `{ sessionId, machineId, vendor, cwd, status, class, startedAt, name }` per fresh transcript | path parse (free) + `stat` + `locate()` |
| **`locate()`** (`claude-tail/locate.ts:14`, `codex-tail/locate.ts:11`) | `sessionId` from the filename, `cwd` from the first record | already bounded: `firstLine()` reads **at most 64 KiB** (`adapter/src/internal/firstLine.ts:12`) and the result comes from `JSON.parse`, so it does not pin |
| **running/ended status** | file size growth + `mtime` | `stat` |
| **Stream events** | a live `FileTailer` + `Session` | **only from `session.attach` onward** |
| **Take-over** (`manager.ts:661`) | `summaries.get(id)` (`:662`) and `mirrorResumeIds.get(id)` (`:675`) — **no tailer, no events**. `await this.stop(id)` (`:693`) no-ops when `sessions` lacks the id (`:171-173`) | free |
| **Archival** | not applicable: `launchArchiverFor` is called only from `startManaged` (`manager.ts:317`), i.e. app-managed sessions. Mirrors are never archived, so evicting a mirror's tailer cannot truncate an archive | — |

**Conclusion: everything eager is already cheap. The expensive work — `source.adapter.start()` at `mirror-discovery.ts:152` — is needed by exactly one client action (`session.attach`) and is currently done for every fresh transcript at boot whether or not anyone looks.**

---

## 5. Design

Seven changes. D1–D3 remove the 417 MB. D4–D6 make the remainder bounded rather than merely smaller. D7 is the opt-out.

### D1 — Deferred adoption: register the summary, not the tailer

`SessionManager` gains a deferred-mirror registry:

```ts
// manager.ts
private readonly deferredMirrors = new Map<string, {
  factory: () => Promise<AgentSession>;
  startSeq: number;         // continue numbering across evict/re-materialise
  lastAttachedMs: number;
}>();
private readonly materialising = new Map<string, Promise<void>>();

registerDeferredMirror(summary: SessionSummary, factory: () => Promise<AgentSession>): void;
```

`registerDeferredMirror` stores the summary in `summaries` (so `session.list`, `listSessionSummaries`, `listSessionSummariesFor` and the relay roster are byte-identical to today) and emits `session.lifecycle{ change: "created", summary }` exactly as `register()` does today. It creates **no** `Session`, **no** `AgentSession`, **no** tailer.

`MirrorDiscovery.adopt` (`mirror-discovery.ts:143`) stops calling `source.adapter.start()` and instead passes it as the factory:

```ts
this.opts.manager.registerDeferredMirror(summary, () =>
  source.adapter.start({ cwd: loc.cwd, args: { transcriptPath: path, pollMs: this.pollMs, startOffset } }));
```

`attach` (`manager.ts:415`) gains one branch before the `unknown session` error: if `sessions` lacks the id but `deferredMirrors` has it, materialise then re-run the attach. Materialisation is de-duplicated through `materialising` so N concurrent attaches produce one tailer:

```ts
private attach(command, ctx): void {
  const live = this.sessions.get(command.sessionId);
  if (!live && this.deferredMirrors.has(command.sessionId)) {
    void this.materialiseMirror(command.sessionId).then(() => this.attach(command, ctx));
    return;
  }
  ...unchanged...
}
```

`materialiseMirror` evicts if needed (D6), calls the factory, and `register()`s the resulting `Session` with `startSeq` so seq numbering continues. `Session` gains `SessionOptions.startSeq` (default 0) and initialises `this.seq = startSeq`.

**Cost after D1: the eager path is `readdir` + `stat` + a 64 KiB `firstLine` read per fresh candidate.** That is the +24 MB scan-churn row of §2.2, minus chokidar (D5), and it does not grow with transcript size.

### D2 — Bounded, chunked, offset-based backfill

`FileTailerOptions` gains:

```ts
startOffset?: number;      // resume point; undefined = derive from backfillBytes
backfillBytes?: number;    // default 1 MiB — how far back from EOF to start when startOffset is absent
backfillLines?: number;    // default 500 — ceiling on lines emitted from the backfill window
maxChunkBytes?: number;    // default 1 MiB — cap on any single read()
```

First `poll()` with no `startOffset` sets `offset = max(0, size - backfillBytes)`; if `offset > 0` it advances past the first `\n` in the window so the first emitted line is never a truncated JSON fragment. Every `poll()` reads in `maxChunkBytes` chunks in a loop rather than `Buffer.alloc(size - offset)` — this also protects the re-materialisation case, where a mirror evicted an hour ago may have grown by hundreds of MB.

Rationale for 1 MiB: at the measured p50 0.9 KB / p90 4.5 KB (§2.3) that is roughly 200–1,000 lines of scrollback, which matches the current 1,000-event ring. The `backfillLines` ceiling exists because a 1 MiB window of 1.33 MB lines is one line; a byte window alone gives unpredictable scrollback depth.

### D3 — Emit flat lines, never slices

Replace the `partial: string` + `split("\n")` path with byte-level splitting, so no emitted line references a large parent:

- `partial` becomes a `Buffer` of unconsumed trailing bytes, not a string. (Safe: `0x0A` never appears inside a UTF-8 multi-byte sequence, so splitting the buffer on `0x0A` cannot land mid-character.)
- Each line is produced by `buf.toString("utf8", lineStart, lineEnd)` — an independent, flat, correctly-decoded string.
- The giant intermediate whole-window string disappears entirely.

This is strictly better than flattening after the fact, and it makes the class of bug in §3.2 unreachable rather than merely bounded by D2.

### D4 — Byte-capped replay ring

`SessionOptions` gains `bufferBytesLimit` (default **4 MiB**). `emitEvent` (`session.ts:63`) charges each event an estimated size and evicts from the front until **both** the count cap (unchanged, 1,000) and the byte cap hold.

Size estimation must not cost a `JSON.stringify` per event at agent token rates. Use `approxBytes(data)`: a recursive walk summing `string.length` and charging 16 bytes per number/bool/null, with a hard budget (512 nodes, depth 8) that charges `bufferBytesLimit` — i.e. "treat as large" — if the budget is exhausted. Under-counting can only make the cap looser, never break correctness; over-counting only shortens scrollback.

Applies to app-managed sessions too, and should: a `tool_result` carrying a large file read has the same shape as a `transcript_line`.

### D5 — Native recursive watch, and split the two intervals

`pollMs` currently does double duty as the discovery rescan interval **and** the tail poll interval (`mirror-discovery.ts:66`, `:131`, `:152`). Split them:

| option | today | proposed default | why |
| --- | --- | --- | --- |
| `pollMs` (tail poll, handed to adapters) | 250 ms | 250 ms | unchanged — this is streaming responsiveness |
| `rescanMs` (full `findJsonl` + `stat` sweep) | 250 ms (same knob) | **15,000 ms** | the watcher provides liveness; the sweep is a safety net. 74 ms every 15 s ≈ 0.5% of a core, from 37.8% |

Replace chokidar in `start()` (`mirror-discovery.ts:127-134`) with one native watcher per root:

```ts
watch(root, { recursive: true }, debounce(200, () => void this.scanOnce()))
```

+0.1 MB instead of +51.4 MB (§2.2). If a root's recursive watch throws (unsupported platform / filesystem), catch it, log once, and drop that root's `rescanMs` to 2,000 ms as the fallback. Chokidar stays a `cadred` dependency — `packages/daemon/src/projects/worktree-watcher.ts:48` still uses it — so this is not a dependency removal, only a de-use in mirror discovery.

### D6 — Eviction: two caps, both LRU

**Both caps are global to the daemon, keyed by `sessionId`, and live on `SessionManager` — not on `MirrorSource`, not on `MirrorDiscovery`, and not per root.** This is deliberate and load-bearing: the input is `MirrorSource[]` each with `roots: string[]` (`mirror-discovery.ts:11-16`), so a per-source or per-root cap would multiply by the number of vendors, and adding a third vendor root later would silently raise the footprint ceiling by 50%. `SessionManager` is the single place that sees all mirrors from all sources, which is why the caps belong there. A per-source cap is a defect, and R4 asserts against it (a two-source fixture must not get two caps' worth of live tailers).

**Live tailers** — `maxLiveMirrors`, default **8**, across all vendors combined.

- Key: mirror `sessionId`. Order: least-recently-attached.
- Eviction is only ever applied to a live mirror with **zero attached connections**. `SessionManager.connections` (`manager.ts:81`) already tracks `connectionId → sessions`, so "attached" is exactly `[...connections.values()].some(c => c.sessions.has(id))`.
- **An attached mirror is never evicted.** If every live mirror is attached, the cap is exceeded rather than enforced; concurrency is user-driven and bounded by the UI. Log once when this happens.
- On eviction: `session.stop()` (which stops the tailer and closes both queues), delete from `sessions`, and write `{ offset: tailer.offset, startSeq: session.lastSeq + 1 }` back into `deferredMirrors`. **Keep the summary** and its status. Emit **nothing** — the mirror is not ended, it is merely not being watched, and clients must not see a state change for an internal cache decision. `FileTailer` exposes a `get offset()` for this.
- On re-attach, the factory is called with `startOffset` so the tailer resumes exactly where it stopped and does not re-emit seen lines, and `startSeq` continues the seq counter so a client holding a `fromSeq` is not thrown backwards.

**Listed summaries** — `maxListedMirrors`, default **200**, LRU by `lastActivityMs`, likewise global.

When the count is exceeded, drop the oldest mirror's summary and `tracked` entry and emit `session.lifecycle{ change: "ended" }` first. This is the fix for §3.4's monotonic growth. The motivation is roster hygiene over long uptime, not bytes — 200 summaries is ~60 KB — and it is the one change here with a visible client effect, so it is deliberately generous (200 ≫ the 39 seen on the busiest machine measured).

### D7 — `--no-mirror` and a config key

`mirror: true` is hardcoded with no way to disable it (`packages/cli/src/cli.ts:245`).

- **Flag:** `cadre up [--port <n>] [--no-mirror]`. `node:util parseArgs` has no `--no-x` negation, so declare the option literally: `options: { port: { type: "string" }, "no-mirror": { type: "boolean" } }`. `ParsedCommand` for `up` gains `mirror: boolean`. Add the flag to `USAGE` (`cli.ts:37`).
- **Config:** a new optional `~/.cadre/config.json` (honouring `CADRE_CONFIG_DIR`), read through the existing `readConfigFile` + zod pattern in `packages/cli/src/pair.ts:46`:

```json
{ "mirror": { "enabled": true, "freshnessHours": 24, "maxLiveMirrors": 8,
              "maxListedMirrors": 200, "backfillBytes": 1048576, "rescanMs": 15000 } }
```

- **Precedence:** `--no-mirror` > `config.json` > defaults. Absent file = all defaults.
- **Default: mirror stays ON.** Two reasons. It is the entirety of Phase 2 and the only CADRE feature that works without the user changing how they launch agents (DESIGN.md §6.2, §11). And after D1–D6 it costs ~1 MB at idle, so "it is expensive" stops being a reason to ship it off. The flag's remaining purpose is privacy and diagnosis — a user who does not want CADRE reading `~/.claude/projects` at all, and a one-command bisect for anyone who suspects mirroring again.

---

## 6. Targets and verification

| # | target | rationale / derivation |
| --- | --- | --- |
| **T1** | **`cadre up`, zero mirrors attached: < 150 MB RSS, independent of transcript history size *and of the number of vendor roots*** | measured mirror-off floor 128.9–134.5 MB (§2.1) + native watch ~0.1 MB per root (§2.2) + summaries (~60 KB at the 200 cap). Expected ~136 MB. Must hold with 1,245 files / 4.67 GB present across two roots, with a synthetic 10× that, and with a third root added. |
| **T2** | **8 mirrors attached — 8 in total across all vendors, not 8 each — worst-case content: < 250 MB RSS** | 8 × (1 MiB backfill window + 4 MiB ring) = 40 MiB logical; ≤ 2× V8 string/object overhead → ≤ 80 MB; 136 + 80 = 216 MB. |
| **T3** | **idle CPU with mirror on, nothing attached: < 2% of one core** | from the measured 37.8% (§2.5). 74 ms sweep / 15 s = 0.5%, plus watcher wakeups. |
| **T4** | **no monotonic growth: RSS after 1 h of transcript churn within 5% of RSS at 1 min** | D6 is the only thing that delivers this; §3.4 is the bug it closes. |
| **T5** | **post-GC `external` < 10 MB with mirrors attached** | the direct signal for §3.2. Today: 137.4 MB. |

Verification uses the same method as §2: `startDaemon({ mirror, relay: false })` from built output, `process.memoryUsage()` sampled at 1 Hz for 30 s, plus PowerShell `WorkingSet64`/`PrivateMemorySize64` on a real `cadre up` for the cross-check. T1/T2/T4/T5 also become automated tests (§8) so they cannot silently regress; T3 is a manual `process.cpuUsage()` check because CI CPU is too noisy to assert on.

---

## 7. Backward compatibility

**No protocol change is needed.** Enumerated against `@cadre/protocol`:

| surface | effect |
| --- | --- |
| `session.list` → `session.list.result` | unchanged. Served from `summaries` (`manager.ts:130`), which D1 still populates eagerly for every fresh mirror. |
| `session.lifecycle{ change: "created" }` | unchanged, still emitted at discovery time, same `SessionSummary` shape. `lastSeq` is `-1` until materialisation — already the initial state of every session. |
| `session.attach` / replay | unchanged wire shape. Replay was **already** best-effort and bounded: `buffered(fromSeq)` filters whatever survives the 1,000-event cap (`session.ts:39`). D2/D4 shrink that window; they do not change its contract. |
| `session.takeover` | unchanged, and verified compatible with a never-materialised mirror (§4). |
| `session.input` / `permission.decision` on a mirror | unchanged — rejected off `summary.class` (`manager.ts:588`, `:706`), which does not require a live `Session`. |
| `SessionSummary` | no field added, removed, or re-typed. |
| relay roster (`listSessionSummariesFor`, `RelayForwarder.listSessions`) | unchanged. |

Three client-visible behaviour changes, all inside the existing schema:

1. **Shorter scrollback** on attach for transcripts longer than the backfill window.
2. **A short delay on first attach** to a mirror while its tailer materialises (one 64 KiB-to-1 MiB read).
3. **Mirrors beyond `maxListedMirrors` leave the roster**, preceded by `session.lifecycle{ change: "ended" }` — an event clients already handle.

No GUI change is required for any of them. (1) is the only one worth a follow-up: the durable answer to full mirror history is the opt-in encrypted archive on `feat/transcript-archival-t1`, not a bigger in-memory buffer.

---

## 8. Migration and rollout

**None needed. Confirmed:**

- `MirrorDiscovery` holds no persisted state — `tracked` and `claimedPaths` are in-memory Maps rebuilt on every boot (`mirror-discovery.ts:51`, `:54`), and Phase 2 explicitly deferred registry persistence (`2026-06-08-phase2-readonly-mirror-design.md` §1, "Out of scope").
- `~/.cadre/state.json` is the `JsonProjectStore` (`packages/cli/src/host.ts:100-102`) and is untouched.
- Transcripts are read-only inputs; nothing in this design writes to `~/.claude/projects` or `~/.codex/sessions`.
- `~/.cadre/config.json` is new and optional; its absence is the current behaviour with the new bounds.
- No relay, database, or on-wire format is involved.

Rollout is a normal release. `--no-mirror` is the rollback lever if mirroring misbehaves, and the previous behaviour is not recoverable by config — deliberately, since it is the bug.

---

## 9. Testing

Repo convention: vitest per package. `pnpm --filter cadred test`, `pnpm --filter @cadre/adapter test`.

### R1 — the regression test that fails today

`packages/daemon/src/mirror-discovery.footprint.test.ts`.

Because the assertion is about process memory, the test **spawns a child** rather than measuring inside the vitest worker — vitest's own heap and module cache make in-process RSS assertions worthless, and a child lets us pass `--expose-gc` without changing pool config.

**The fixture seeds both vendor roots, and the root list is a parameter.** A single-root fixture would exercise half the real input and, worse, would pass against a per-source cap — which is exactly the defect D6 is shaped to avoid. Signature of the fixture helper:

```ts
seedTranscripts({ roots: [{ vendor: "claude", dir, n, mib }, { vendor: "codex", dir, n, mib }] })
```

with Claude records written as `<sessionId>.jsonl` under an encoded-cwd directory and Codex records as `rollout-<ts>-<uuid>.jsonl` with a leading `session_meta` line, matching what `locateClaude` / `locateCodex` actually parse.

1. Fixture: `mkdtemp` **two** roots. Write **N = 5 per root** (10 total) synthetic transcripts of **4 MiB** each (40 MiB total), all `mtime` = now. Claude lines are valid `{"type":"user","cwd":"/tmp/p","message":{"content":[...]}}` records; Codex lines are valid rollout records. Include, in each root, one 1.3 MB line to exercise the p100 case and one record with an unrecognised `type` so the `transcript_line`-with-`raw` path (§3.2) is hit.
2. Child script: import `cadred`, construct `MirrorDiscovery` with **both** fixture sources (and only those — never the real home directory), `await scanOnce()`, settle 2 s, `global.gc()` ×4, print one JSON line of `{ rss, heapUsed, external }` deltas against a pre-scan baseline captured after imports.
3. Assertions: `heapUsed` growth **< 20 MB**, `external` growth **< 5 MB**, and `adapter.start` call count **= 0** — for the **combined** two-root run, i.e. one budget for the whole daemon, not one per source.

**Today this fails on all three**: the current code reads all 40 MiB, retains slices, and calls `start()` 10 times — heap growth alone is ~40–80 MB and `external` ~40 MB. Scaling knobs (`CADRE_FOOTPRINT_TEST_N`, `..._MB`, `..._ROOTS`) let CI run 2 roots × 5 × 4 MiB (~1 s of fixture writes) while a nightly job runs 2 × 20 × 8 MiB (320 MiB) for the T1/T2 numbers proper.

Two further cases, both asserting the **same** bounds as the base case — this is what proves *bounded regardless of input size or shape*:

- **Scale:** `N` quadrupled to 20 per root. The bound must not move.
- **Root count:** a **three**-root fixture (duplicate the Claude source into a second directory, simulating a future vendor). The bound must not move. This case fails against any per-source cap and is the reason it exists.

### R2 — `packages/adapter/src/mirror/tail.test.ts` additions

- Backfill starts at `size - backfillBytes` and the first emitted line is complete valid JSON (no truncated fragment).
- `backfillLines` ceiling is honoured when the window contains more lines than the cap.
- Explicit `startOffset` resumes exactly: append, construct at the old offset, assert only new lines arrive.
- A read larger than `maxChunkBytes` is chunked, and a line spanning a chunk boundary is emitted **once**, intact.
- A multi-byte UTF-8 character straddling a chunk boundary is not corrupted (write `"é"` at the boundary; assert no `U+FFFD`). This is the test that protects D3's byte-level split.
- Truncation/rotation handling (existing behaviour, `tail.ts:32`) still works with a non-zero start offset.

### R3 — `packages/daemon/src/session.test.ts` additions

- Byte cap evicts oldest events while the count cap is nowhere near reached (push 5 × 1 MiB events into a 4 MiB ring → 3 remain).
- Count cap still applies for many small events.
- `approxBytes` node/depth budget: a deeply nested payload is charged as large rather than walked unboundedly.
- `startSeq` continues numbering; `buffered(fromSeq)` behaves correctly across a seq gap.

### R4 — `packages/daemon/src/mirror-discovery.test.ts` additions

Using a counting fake adapter (the existing `testing/mirror-sources.ts` helpers make this cheap):

- A fresh transcript produces a `session.lifecycle{created}` with the right summary and **zero** `adapter.start()` calls.
- `session.attach` materialises it: exactly one `start()` call, and events flow.
- Two concurrent `session.attach` calls produce exactly one `start()` call.
- At `maxLiveMirrors`, materialising an 11th evicts the least-recently-attached **unattached** mirror; an attached mirror is never chosen; when all are attached the cap is exceeded rather than an attached mirror evicted.
- **The cap is global across sources:** with two fixture sources each holding more than `maxLiveMirrors` fresh transcripts, attaching to mirrors from both vendors alternately yields at most `maxLiveMirrors` live tailers **in total**, not per vendor. Same for `maxListedMirrors`.
- Eviction emits no daemon event, and the summary remains in `session.list`.
- Re-attach after eviction resumes from the stored offset (already-seen lines are not re-emitted) and continues the seq counter.
- At `maxListedMirrors`, the oldest summary is dropped with a preceding `session.lifecycle{ change: "ended" }`.
- Native-watch fallback: when the watcher constructor throws, `start()` still resolves and the fallback `rescanMs` is used.

### R5 — must stay green unchanged

`mirror-discovery.test.ts` (existing cases), `manager.mirror.test.ts`, `mirror.e2e.test.ts`, `codex-mirror.e2e.test.ts`, `takeover.e2e.test.ts`, `codex-takeover.e2e.test.ts`, and the `@cadre/adapter` `claude-tail` / `codex-tail` suites. Add one case to `manager.mirror.test.ts`: `session.takeover` on a **never-materialised** mirror forks correctly (this is the §4 claim, and it should be a test rather than a reading of `stop()`).

---

## 10. Risks and open questions

1. **Scrollback regression is the real cost of this design.** 1 MiB / 500 lines is tuned to the measured distribution (§2.3), but a user attaching to a mirror of a very long session now sees less history than before. *Open:* should the window be line-count-driven (read backwards until N newlines) rather than byte-driven? Line-driven gives predictable UI depth, byte-driven gives predictable memory. The proposal takes byte-driven with a line ceiling. Revisit once the archival work can serve full history on demand — at which point the in-memory window can shrink further.
2. **`approxBytes` is an estimator.** It can undercount unusual payload shapes, which loosens the cap. Mitigated by the node/depth budget charging "large" on exhaustion. It cannot produce incorrect events, only a ring that is somewhat bigger or smaller than nominal. If T2/T5 fail in testing, the fallback is to charge `JSON.stringify(event).length` for `transcript_line` events specifically (the known-large kind) and estimate the rest.
3. **Native recursive `fs.watch` is verified on Windows only in this document** (+0.1 MB, events observed). macOS should be equivalent (FSEvents); Linux recursive watch is newer and has known limits on some filesystems, and network/virtual filesystems may drop events anywhere. Mitigated by the `rescanMs` safety net, which is also the documented fallback — but the fallback interval (2 s over 1,245 files ≈ 3.7% of a core) is worth re-measuring on Linux before defaulting to it.
4. **`maxLiveMirrors = 8` is a guess.** No measurement exists of how many mirrors a user attaches at once; the GUI's session list makes many-at-once plausible. The cap is soft for attached mirrors precisely because guessing low must not break the feature. Instrument the "cap exceeded" log and revisit with real data.
5. **The 24 h freshness window is now the only thing bounding the *listed* set below `maxListedMirrors`.** After D1 the eager cost per candidate is a 64 KiB read, so a much wider window (a week) becomes affordable and would be a genuine UX improvement. Not proposed here — it changes what users see, which is a separate decision from fixing the footprint. Flagged because the constraint that justified 24 h has been removed.
6. **Adjacent, same class of bug, out of scope:** `packages/daemon/src/projects/worktree-watcher.ts:48` runs chokidar over a whole worktree path with `ignored: /\.git\//` and **no** depth limit and **no** `node_modules` exclusion. On a repo with a populated `node_modules` this will show the same per-path cost measured in §2.2 (51 MB for 2,226 paths), multiplied per registered worktree. It does not appear in the mirror-off baseline because no worktrees were registered. Worth its own measurement and probably its own fix.

---

## 11. Process notes

Per `CLAUDE.md`: **Claude implements; Codex reviews only.** Review with `mcp__codex__codex`, `model: "gpt-5.6-sol"`, read-only, asked for a specific defect list rather than a verdict — and because its sandbox cannot reliably read this repo (Windows error 1312), the relevant excerpts (`tail.ts`, the `adopt`/`attach` diffs, the `approxBytes` implementation, and the measured before/after numbers) must be pasted into the prompt rather than referenced by path.

Commits follow Conventional Commits with scope `cadred` for D1/D4/D5/D6, `adapter` for D2/D3, `cli` for D7. Reference `DESIGN.md` §6.2 and this document in bodies. No AI co-author or generated-with trailers.

Suggested commit sequence, each independently green:

1. `fix(adapter): tail transcripts from a bounded offset` — D2 + D3 + R2. Largest single win, and safe on its own.
2. `fix(daemon): cap the session replay ring by bytes` — D4 + R3.
3. `perf(daemon): defer mirror tailers until first attach` — D1 + R4 (deferral cases) + R1.
4. `perf(daemon): watch transcript roots natively and slow the rescan` — D5.
5. `fix(daemon): evict idle mirror tailers and stale mirror summaries` — D6 + R4 (eviction cases).
6. `feat(cli): add --no-mirror and mirror config` — D7.
