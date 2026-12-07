# Desktop transcript cold-open performance (#1775)

Measured on Windows 11 against sanitized, immutable synthetic fixtures (empty control, short ~80 KiB Codex/Claude, ~74 MiB Codex rollout modeled on real record/key distributions with a 1.5 MiB trailing tool burst, and ~21 MiB Claude DAG transcript) using the release `cadre` daemon (`--port 0`, isolated `CODEX_HOME`/`CLAUDE_CONFIG_DIR`) and the production `@cadre/client` bundle in Chromium.

Each run starts a fresh daemon (empty in-memory `round_indexes` cache) and a fresh browser context (empty transcript cache), waits for initial app boot traffic to settle, then measures click-to-first-visible-message, click-to-first-visible-answer, and full round-index completion over repeated cold opens (`n = 3`, median reported). OS file caches were warm across baseline and fix runs; app launch is excluded.

## Root causes identified in the cold-open trace

1. **`session.attach` head-of-line blocking `recent:opening`**: `openSession` sent `session.attach (fromSeq: 0)` ahead of `session.rounds (recent:opening)`. On cold opens over bandwidth- or RTT-constrained links, the daemon immediately enqueued 110–125+ `session.event` replay frames (413–483 KiB) ahead of the 3 KiB `recent:opening` reply, adding 1.6+ s to first visible message on a 50 ms / 2 Mbps link.
2. **Background `session.history` competing with round-index pagination**: `pumpHistory` jumped into the microtask gap between `recent:opening` -> `recent:` and between consecutive `hasMore: true` round-index pages (and capped its yield at 1.5 s), dumping 367–471 KiB `session.history` pages onto the wire in front of index completion.
3. **Redundant round-index reads on remote links and after attach**:
   - The 100 ms `recent:opening` head-start timer fired a duplicate `recent:` RPC whenever remote RTT pushed a short/cached canonical `recent:opening` reply past 100 ms.
   - A daemon-synthetic `{ state: "idle" }` (no `stopReason`) emitted when a mirror tailer materialised on cold attach triggered a redundant full round-index reload 500 ms later.
4. **Heavy JSON allocation in `opening_preview` and `CompactIndexValue`**: `opening_preview` called full `read_window` without streaming field skips, and `CompactIndexValue` still allocated heap strings/trees for Codex `aggregated_output`, `guardian_history`, `replacement_history`, `parsed_cmd`, token usage records, and string-valued `input`. `IndexedRound` also re-serialized each summary to JSON twice (cache accounting + page sizing).
5. **Two-frame hidden delay in `useTranscriptFirstPaint`**: `useTranscriptFirstPaint` waited two full `requestAnimationFrame`s after `available` became `true` even though child `TranscriptThread`'s `useLayoutEffect` had already scrolled to the bottom before the parent layout effect ran.

## Changes

- **Daemon (`crates/cadre-adapter/src/history.rs`, `crates/cadred/src/round_history.rs`, `crates/cadred/src/history.rs`, `crates/cadred/src/host.rs`)**:
  - Expanded `CompactIndexValue` to stream-skip `aggregated_output`, `guardian_history`, `replacement_history`, `parsed_cmd`, `internal_chat_message_metadata_passthrough`, `rate_limits`, `thread_token_usage`, `turn_token_usage`, and string-valued `input` (preserving object-valued `TodoWrite` input and `FileChange.changes`).
  - Added `read_opening_window` using `CompactIndexValue` + `compact_index_record` for `opening_preview`, and cached `summary_bytes` on `IndexedRound`.
  - Added `HistoryService::begin_opening_read` / `wait_opening_settled` (bounded at 250 ms) in both `DaemonHost` and `RelayHistoryHost` so a `session.attach` arriving right behind `recent:opening` waits until the 3 KiB opening reply is enqueued onto the outbound transport before emitting replay frames.
- **Client (`packages/client/src/store/controller.ts`, `packages/client/src/components/transcript/roundHistory.tsx`, `packages/client/src/components/transcript/firstPaint.ts`)**:
  - Send `prefetchOpeningRounds` before `attachOnce` in `openSession`, and include `"gemini"` alongside `"codex"` and `"claude"`.
  - Raised `OPENING_CANONICAL_HEAD_START_MS` to 250 ms (provisional replies still kick off `recent:` immediately in `.then()`).
  - Added a 250 ms per-machine paging grace window (`roundIndexPagingUntil`) and 5 s bounded yield in `pumpHistory` so background `session.history` does not interleave with active round-index pagination.
  - Ignored bare daemon-synthetic `{ state: "idle" }` live events (without `stopReason`) on initial attach when the latest round is already complete in `roundHistory`'s 500 ms refresh check.
  - Captured the post-layout-effect geometry baseline synchronously in `useTranscriptFirstPaint` so a steady transcript reveals on the first animation frame while still deferring on any reflow or scroll change.

## Comparison matrix (sanitized fixtures, release daemon + production client bundle)

### Daemon RPC latency (local loopback, cold `round_indexes` cache)

| Fixture | Size | Baseline `opening` / `fullIdx` | After `opening` / `fullIdx` |
| --- | ---: | ---: | ---: |
| `empty-codex` | 0.00 MiB | 0.6 / 0.4 ms | 0.7 / 0.4 ms |
| `short-codex` | 0.08 MiB | 0.7 / 0.7 ms | 0.8 / 0.8 ms |
| `short-claude` | 0.08 MiB | 0.8 / 0.8 ms | 0.8 / 0.8 ms |
| `large-codex-74m` | 74.33 MiB | 9.5 / 87.7 ms | **7.9 / 69.1 ms** |
| `large-claude-20m` | 21.00 MiB | 2.4 / 24.3 ms | **2.1 / 24.7 ms** |

### Client click-to-visible-message (local, 0 ms RTT, unlimited bandwidth, median of 3 cold runs)

| Fixture | Baseline `visMsg` / `idxDone` | After `visMsg` / `idxDone` | Budget |
| --- | ---: | ---: | --- |
| `empty-codex` | n/a / 11.6 ms | n/a / 13.3 ms | control |
| `short-codex` | 89.9 / 33.7 ms | **81.9 / 29.0 ms** | < 100 ms |
| `short-claude` | 77.5 / 32.2 ms | **66.3 / 32.4 ms** | < 100 ms |
| `large-codex-74m` | 82.4 / 183.9 ms | **62.8 / 152.6 ms** | < 1,000 ms |
| `large-claude-20m` | 112.8 / 81.0 ms | **55.6 / 73.4 ms** | < 1,000 ms |

### Client click-to-visible-message (simulated remote link: 50 ms RTT, 2 Mbps serialized link, median of 3 cold runs)

| Fixture | Baseline `visMsg` / `idxDone` | After `visMsg` / `idxDone` | Errors / timeouts |
| --- | ---: | ---: | ---: |
| `empty-codex` | n/a / 643.6 ms | n/a / 284.2 ms | 0 |
| `short-codex` | 1,328.2 / 1,276.5 ms | **135.5 / 79.6 ms** | 0 |
| `short-claude` | 158.6 / 115.6 ms | **165.2 / 132.2 ms** (1 rounds frame vs 2) | 0 |
| `large-codex-74m` | 1,748.5 / 4,247.8 ms | **197.6–330.6 / 2,811–2,943 ms** | 0 |
| `large-claude-20m` | 144.1 / 4,195.2 ms | **95.3–97.3 / 2,325 ms** | 0 |

All non-empty fixtures painted their first visible answer (`visAns === visMsg`) on the first reveal frame with zero timeouts, zero `session.history` interference during cold open, and zero regressions across `e2e/transcript-first-paint.spec.ts`, `e2e/round-history-lazy.spec.ts`, and `e2e/mirror-follows-tail.spec.ts`.
