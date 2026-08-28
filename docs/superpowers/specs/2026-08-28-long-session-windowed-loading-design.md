# Windowed loading for long sessions

**Date:** 2026-08-28
**Status:** design, approved for planning
**Scope:** `@cadre/client`, `cadred`, `@cadre/protocol`, `@cadre/adapter`, `cadre-adapter`

## The ask, and how it changed

The request was: stop loading everything, load the last N messages, load newest-first, and
fetch more as the reader scrolls up.

Two of those already exist, and one of them cannot be built as stated. What follows records
the measurements that redirected the design, because the naive version of each idea is
plausible and wrong in a way that is expensive to discover during implementation.

## Measured problem

Local corpus, 2026-08-27:

| Vendor | Files | Total | Median | p90 | Max |
|---|---|---|---|---|---|
| Claude JSONL | 1,294 | 3.66 GB | 712 KB | — | 67 MB |
| Codex rollout | 1,102 | 1.92 GB | 296 KB | 2.4 MB | 308 MB |

**The median session is fine.** This work is about the long tail. On one 11,335-line /
40.2 MB Claude session: p50 line 1.3 KB, p99 65 KB, largest single line **1.35 MB**, and the
20 largest lines hold 18.3% of the file. The last 200 lines are 0.43 MB — about 1% of the
bytes.

Two consequences that shape every bound below:

- A tail sized in **messages does not bound bytes**. One message reached 1.35 MB. Every
  window in this design is bounded by bytes first, with a line count as a secondary cap.
- `MAX_ARCHIVE_PLAINTEXT_BYTES = 32 MB` (`packages/client/src/crypto/archive-reader.ts:34`)
  refuses the *whole* archive, so a 67 MB Claude or 308 MB Codex session **cannot be opened
  at all today**. That is a dead path, not a slow one, and it is the sharpest justification
  for Track C.

## What already exists

**The view already windows.** `packages/client/src/components/transcript/Transcript.tsx`
mounts the last `WINDOW_STEP = 120` messages (`:135`), grows the window on scroll-up via
`extend()` (`:369`, triggered at `:619`), and re-anchors `scrollTop` against the height
delta after growing upward (`:592`). `[overflow-anchor:none]` at `:742` is load-bearing: with
browser scroll anchoring on, a 400-event burst left the viewport 273,000px from the end with
20,481 DOM nodes; with it off, 120 mounted / 3,841 nodes / 0px.

**The live path loads too little, not too much.** For a running or resumed session the
reachable history is capped three times over:

| Layer | Bound | Anchor |
|---|---|---|
| Tailer's first read | last 1 MiB, ≤ 500 lines | `crates/cadre-adapter/src/mirror/tail.rs:30-41` |
| Replay ring | 1000 events / 4 MiB, evicted from the front | `crates/cadre-daemon/src/session.rs:30-33` |
| `session.attach` | `{ sessionId, fromSeq }`, `nonnegative()` — no limit, no direction | `packages/protocol/src/commands.ts:165` |

So on an 11,335-line session a reader sees roughly the last 500 lines, scrolls up, hits
`start === 0`, and stops. The older 95% is unreachable by any client and no protocol field
can ask for it. There is no "load everything" to switch off.

**What is genuinely unbounded** is the archive read (whole file decrypted and normalized in
the tab, `archive-reader.ts:106`) and the client's cost of holding events at all (below).

## Rejected: the backward `parentUuid` walk

The appealing idea — read the JSONL backwards from the tip, follow `parentUuid` up, and emit
the active thread, skipping abandoned rewind drafts by construction — is unsound. It is
recorded here because it is the obvious design and it survives casual scrutiny.

**It reaches too little.** Corpus of 40 transcripts / 87,964 records / 55 compaction
segments: a tip-walk reaches **62.11%** of records. `/compact` starts a brand-new root with
no parent link across the boundary — on the 11,335-line file, roots sit at index 0, 2435,
4491, 6506, each immediately before an `isCompactSummary` record. A tip-walk stops dead at
the last compact and reports 18.7% of that file as the whole history.

**A per-segment ancestor walk reaches 98.71%, and that number is misleading.** An ancestor
path is not the live thread:

> **Most forks are not branches.** An assistant message with N tool_use blocks is written as
> N chained `assistant` records that all share one `message.id`, and each `tool_result`
> attaches to the record holding *its* `tool_use`. So a perfectly linear turn forks: 54 of 60
> sampled files contain such a fork, and the leaf-to-root path through one of them drops
> whole tool calls.
> — `packages/adapter/src/claude-tail/thread.ts:19-22`

So the 1.29% an ancestor walk excludes is a **mix of abandoned drafts and live messages**,
not clean pruning. `thread.test.ts:88-99` pins the second class: a human sentence typed as a
sibling of a tool result, which an ancestor walk deletes.

Three further refutations, each with a test in-repo:

- **The tip need not be live.** `thread.test.ts:206-211` — a record appended onto an
  already-superseded branch is the last line of the file, and its entire ancestry is pruned.
  A backward walk from it renders the abandoned branch as the conversation.
- **`parentUuid` can point forward.** `thread.test.ts:174-177`; measured at 5 records in
  87,964 (0.006%). So "follow parentUuid upward" is not even guaranteed to move backward
  through the file.
- **29% of records are not in the graph.** 3,326 of 11,335 records carry no `uuid`
  (`mode`, `last-prompt`, `ai-title`, `file-history-*`) and pass through in file position
  (`thread.ts:167-174`).

Selection also needs sibling *file order* under a shared parent (`thread.ts:228-243`),
`message.id` grouping for assistant chains (`:313`), the pruned-subtree set, and a lane index
per `agentId` — all of which require a forward `parent → children[]` index over the window.

## The design

### Shared nucleus

**A bounded byte window read from EOF, resolved forward through the existing normalizer.**
No new DAG algorithm: this is what `FileTailer::prime` (`tail.rs:178-186` — seek to
`size - backfill_bytes`, drop the partial first line) already does, feeding
`ClaudeThread::flush` (`claude_tail/mod.rs:310-318`). The work is to make the window's size
and position parameters a client can move, rather than constants.

Where a window starts mid-conversation, a **seam marker** is rendered. Its meaning is
"earlier history is not loaded", and it is honest about a defect already documented at
`claude_tail/mod.rs:154-164`: a rewind whose winning sibling lies outside the window yields
the loser. Pruning is exact for any branch point inside the window; above the seam we prune
what we can and say so. Corpus exposure is small — drafts are ~1.3% of records — and the
objection in `archive-reader.ts:170-177` is to a truncation the UI cannot *distinguish* from
a short session, which a marker resolves.

Vendor differences:

- **Claude.** Re-run `normalizeClaudeTranscript` over the whole accumulated suffix on each
  extend. Idempotent, no incremental thread state to keep correct.
- **Codex.** Lines are independent (`codex_tail/mod.rs:114-117` — deliberately no thread
  reconstruction). But `session_meta` is always line 0 and appears nowhere else, and
  `locate_codex` refuses a file whose first line is not one (`codex_tail/mod.rs:38-42`). So a
  Codex reader fetches **line 0 plus the tail**. `turn_context` is sticky state and is
  already dropped by the normalizer, so a suffix loses nothing that renders.

### Ordering key: transcript byte offset

Prepended history needs an ordering key below what is on screen. `seq` is currently the ring
position (live) or the array index (archive, `ArchivedSessionView.tsx:236`), and message ids
derive from it — `convert.ts:411-428`:

> a late-arriving lower `seq` would shift every later index and churn every id. Deriving the
> id from the event's own `seq` makes it immune to insertion position.

History events therefore take a `seq` derived from their **transcript byte offset**:
monotonic, stable, and defined for any window without knowing the file total. Live ring
events keep their existing `seq`; the two spaces are reconciled at the join. Renumbering on
prepend is rejected — it churns every id, forcing a full remount and discarding the scroll
anchoring that already works. Negative `seq` is rejected because `OUT_OF_BAND_SEQ = -1`
already means "per-connection refusal, not part of the ordered stream" (`events.ts:42`).

### Track A — client cost (no protocol change, ships alone)

Delivered first: it fixes the symptoms named in the request, and it builds the harness B and
C need to prove they helped.

1. **Benchmark harness.** None exists — zero `.bench.ts` files in the repo, and the largest
   transcript fixture is 13 events (`scenarios/seed.ts:391`). Every complexity claim below is
   read from control flow, not profiled. The harness is the first task and the baseline it
   produces gates the rest.
2. **Coalesce event bursts.** There is no batching between socket and store:
   `relay-client.ts:675` → `engine.ts:177` → `controller.ts:1771` → `store.ts:2155`
   `applyEvent` → `:2272` `patchContext`. N replayed events are N `set()` calls, each
   allocating a new `contexts` Map, `transcripts` Map, events array and 17-field state
   object, then running every mounted selector synchronously. Batch frames arriving in one
   tick into a single `patchContext`.
3. ~~Fix `createMessageMemo`'s Θ(N²) with a prefix short-circuit.~~ **Dropped by measurement,
   2026-08-28.** The quadratic was never slow calls: one conversion over 11,335 events is
   5.1ms cold and 7.1ms for a subsequent single append. Coalescing (2) removes the count and
   with it the whole cost, so a prefix bail would be speculative work on a path that is no
   longer hot. Revisit only after Track B pages history in and `N` exceeds the 1000-event
   ring, where 7.1ms per append at ~25 events/second would cost ~18% of a core.
4. ~~Narrow the chat-list subscriptions.~~ **Dropped by measurement, 2026-08-28.** The premise
   held — `use-chat-list.ts:20` does subscribe to the whole `transcripts` Map, so the model
   rebuilds on every event of every session — but the rebuild is **0.58ms at 320 sessions and
   flat in transcript length** (0.555ms at 200 events/session, 0.581ms at 2,000), because
   `sessionTitle` breaks on the first `user_message` and `lastActivityAt` reads the last element
   rather than scanning. At 25 events/second that is ~1.5% of a core.

   So this is O(sessions), not O(session length), and does not belong to this track. What is
   left is child reconciliation rather than the model build — `store.ts:1765` already says so —
   and narrowing the subscription would still be the fix for it. Filed as sidebar work, gated on
   a measurement of the *render*, which the model-build benchmark above does not cover.
5. **Cap the per-session array** (`store.ts:267`, currently unbounded), which becomes safe
   only once Track B can refetch what was dropped. Sequenced after B lands.

Conversion is **not** windowed. `Transcript.tsx:304-308` documents why: tool pairing, orphan
detection and id uniqueness need every event, and a window over the events "would turn a
result whose call sits above the window into a fabricated 'unknown tool' line."

### Track B — `session.history` (protocol + daemon)

`session.history { sessionId, before?, maxBytes, maxLines }` → `{ events, cursor, hasMore }`.

**Correction, 2026-08-28:** this shipped with a fourth field, `seam`, which was removed the same
day. The daemon computed `hasMore` and `seam` from one expression (`start > floor`), so the pair
advertised a `!hasMore && seam` state that cannot occur. Both candidate divergences named below fail
on inspection: the Codex floor **is** the byte after line 0, so reaching it yields a contiguous
window, and `crates/cadre-archive/src/fork.rs` writes a forked session's whole transcript before the
fork spawns, so its first byte is the conversation's first message. `hasMore` drives the seam bar.

- `before` is an **opaque cursor over a byte offset**, following #459's discipline
  (`crates/cadre-adapter/src/search.rs:400`) — not a `seq`, which is ring-relative and has no
  meaning in the file.
- The daemon seeks `size - offset`, drops the partial first line (`title.rs:155-157` states
  the rule: only when the window really started mid-file), and resolves the window forward
  through a fresh `ClaudeThread`.
- Target enumeration reuses `crates/cadred/src/search.rs`: `TrackedTranscript` from the
  mirror index first, then `LocateTranscript` for CADRE-spawned sessions.
- The scan is blocking by design (`search.rs:18-25`) and belongs in `spawn_blocking`.
- Client seam: `Transcript.tsx:629`'s `start === 0` guard becomes the fetch trigger instead
  of a dead end.

### Track C — archive tail-first (browser, E2E)

- **Select the tail by cumulative bytes**, not by chunk count. `ArchiveChunkEntry.size`
  (`packages/protocol/src/relay.ts:1085`) is the exact plaintext length, written from
  `delta.len()` (`archiver.rs:917`) and summed into `totalBytes` server-side, so a prefix sum
  gives every chunk's file offset with no protocol change. Chunk size is **uncapped** —
  `FLUSH_SIZE_THRESHOLD = 256 KB` is a minimum flush trigger, not a maximum — so "last k
  chunks" has unbounded cost.
- **Stitch, then decode once.** Chunk boundaries are arbitrary byte offsets, mid-line and
  even mid-UTF-8-codepoint (`archiver.rs:825-842`, short reads tolerated at `:144-159`).
  `bytesToUtf8` uses a non-fatal `TextDecoder`, so decoding chunks individually would
  silently insert U+FFFD. Preserve the property pinned by
  `archive-reader.test.ts:148-171`.
- **Unwrap lazily per `keyId`.** `unwrapArchiveSessionKeys` currently throws if *any* epoch is
  unopenable (`archive-reader.ts:257-264`), so a grantee with recent-epoch-only access cannot
  read an archive whose tail they can decrypt. Fixing this is in scope; it is a latent bug
  this change is well placed to remove.
- **Reverse the refusal policy.** `archive-reader.ts:170-177` argues no prefix should ever
  reach the screen. A suffix with a seam marker is a different artifact from the
  indistinguishable truncation that argument targets. This rewrites the policy tests at
  `archive-reader.test.ts:288-382`, their i18n keys, and the mirrored prose at
  `ArchivedSessionView.tsx:58-91`.
- `rawJsonl` (`ArchiveReadResult`) has **zero production consumers** — fork-resume shipped in
  Rust (`crates/cadre-archive/src/fork.rs:82`). Holding only a suffix breaks nothing outside
  tests.
- **Presigned URL TTL is 300 s** (`DefaultArchiveURLTTL`) and re-fetching contents re-presigns
  every chunk (`archive_routes.go:860-870`). A chunk-range parameter on the contents route is
  deferred to a follow-up unless the benchmark shows it matters.

## Testing

- **Falsification is required per change.** Break the code, watch the test go red, restore.
  See `verify-tests-fail-without-fix` — three client tests have previously passed without
  exercising the behaviour they named.
- **Window fidelity is the gating measurement** and sets the default window size: for a
  window of X MB, how many live records does a forward `ClaudeThread` resolve differ from the
  whole-file resolve, across the local corpus? This is a harness task in Track A, not a
  guess to be made in review.
- Corpus regression: the reverse-window reader runs over the local corpus (1,294 Claude +
  1,102 Codex files) asserting no panic, no unparseable-line growth, and a bounded seam count.
- Track A asserts allocation/publish *counts*, not wall-clock, so the assertions survive CI
  variance. Existing node-count tests at `Transcript.test.tsx:966-1100` stay green.
- Track C keeps `ArchivedSessionView.test.tsx:94-144` ("read once, however busy the app is")
  green; incremental reads must not regress it into a read-per-event.
- New e2e specs go in small files with `test.describe.serial` where they share a stored
  layout — CI shards by file.

## Sequencing

A first, then B and C in parallel. A is self-contained, needs no protocol change, and
produces the baseline; B and C both prepend into the client, so running them against an
un-coalesced store would make scroll-up slower the further back the reader goes, with no
harness to notice. A5 (capping the store array) lands after B, since it depends on refetch.

Each track is its own PR under the repo's merge-when-conflict-free policy.

## Measured outcome of A1-A2

Landed 2026-08-28. Over the store and conversion path, applying a replay burst:

| events | before | after | |
|---|---|---|---|
| 1,000 | 243ms | 0.8ms | 296× |
| 4,000 | 3,558ms | 1.7ms | 2,062× |
| 11,335 | 41,119ms | 5.0ms | 8,291× |

11,335 events is the largest Claude transcript in the local corpus. This is a microbenchmark of
the store write plus the transcript conversion, **not** end-to-end app open time — the React
render and selector cascade are on top of it. It is the cost this change was aimed at, not a
claim about the whole frame.

The e2e suite was red before and after with the same six failures (app-boot ×4, badge-layer ×2),
run against an identical binary with only the source differing.

## Open items

- Default window size — set by the fidelity measurement above.
- Whether the join between byte-offset `seq` and ring `seq` needs a protocol-visible
  discriminator, or whether disjoint ranges suffice. Resolve during Track B planning.
- Chunk-range parameter on the archive contents route: deferred, revisit if presigning cost
  shows up.
