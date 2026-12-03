# Desktop transcript render: shared session and turn edit calculations

Mounted turn cards (`TurnEditsCard`), tool rows (`useCallEdits`), and the Review
panel (`ReviewView`) all read the same `SessionEdits` for a session. Previously:

- Every mounted indexed turn card called `editsOfRoundEvents` independently,
  re-running `joinRoundReviewEvents` and `sessionEdits` once per card.
- Outside `RoundHistoryContext` (such as `ReviewView`), indexed review history
  recomputed `sessionEdits(joinRoundReviewEvents(indexed, live))` with no cache.
- `editsOfEvents` cached only a single `{ older, edits }` slot keyed on `live`,
  causing cache thrashing when multiple sessions shared an empty `live` array.
- `useSessionEdits` held three separate store subscriptions (`transcripts`,
  `history`, `roundHistoryViews`), re-rendering mounted turn cards whenever
  `roundHistoryViews` updated or when streaming `assistant_text` / `thinking`
  chunks appended to `live`.
- `joinRoundReviewEvents` scanned and copied `history` even when `live` was
  empty, and spread slices into `Array.prototype.push`.

## Reworked caching and subscription model

- **Per-path two-level WeakMap caches** (`editsOfEvents`, `editsOfRoundEvents`,
  `editsOfIndexedReviewEvents`): each path has its own cache keyed on its
  `(primary, live)` snapshot pair, so all mounted turn cards and tool rows
  inside `RoundHistoryContext` share one `editsOfRoundEvents` entry, outside
  readers such as `ReviewView` share one `editsOfIndexedReviewEvents` entry,
  and legacy/archive views share one `editsOfEvents` entry without single-slot
  thrashing on shared empty `live` arrays or retaining old snapshots after GC.
- **Structural live-prefix reuse**: trailing non-structural live events
  (`assistant_text`, `thinking`, `status`, `usage`, and subagent events) after
  the last visible `user_message` / `tool_call` / `tool_result` reuse the
  existing `SessionEdits` object identity (via `WeakRef` so long-lived primary
  keys cannot pin old live buffers). When `live` contains no visible structural
  events, `editsOfRoundEvents` skips `joinRoundReviewEvents` and prompt-index
  remapping altogether.
- **Single store subscription**: `useSessionEdits` subscribes once through
  `useOptionalSessionState` and returns the cached `SessionEdits` reference
  directly, so unrelated `roundHistoryViews` / `history` updates and streaming
  text deltas keep `Object.is` identity and skip re-rendering turn cards.
- **Zero-copy empty-live join**: `joinRoundReviewEvents` returns `history`
  directly when `live` is empty and copies ranges with index loops rather than
  spreading slices onto the call stack.

## Isolated benchmark

Measured on Windows with:

```sh
pnpm --filter @cadre/client exec vitest bench --run src/components/diff/turn-edits.bench.ts
```

| Case (12 edited turns) | Mean | Relative |
| --- | ---: | ---: |
| One shared calculation per snapshot (1 miss + 11 hits) | 0.0122 ms | **9.7× faster** |
| 12 streaming text appends after a live edit (prefix cache hit) | 0.0177 ms | **6.7× faster** |
| Force a cache miss per card (12 distinct snapshot identities) | 0.1181 ms | baseline |

Both snapshot cases allocate the same number of arrays; the forced-miss case
hands each call a distinct array identity to measure repeated recomputation
through the cache rather than an end-to-end desktop open time.
