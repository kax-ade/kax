# Desktop transcript render: indexed turn edits

Indexed turn cards used to join the same history and live snapshots and compute
the same net file diffs independently. The desktop now shares one result per
pair of immutable event arrays; changing either array invalidates that result for
the next render.

## Isolated benchmark

Across two Windows runs, the synthetic 12-card benchmark averaged 0.013-0.028
ms for one miss and 11 cache hits, versus 0.143-0.246 ms for 12 forced misses.
Both cases allocate the
same number of arrays; the forced-miss case uses a different identity for
every card. This compares two call patterns through the new cache, not a
benchmark against the old implementation.

```sh
pnpm --filter @cadre/client exec vitest bench --run src/components/diff/turn-edits.bench.ts
```

## Live WebView observations

Two single-open observations of a 74 MiB Codex conversation in a fresh Windows
development WebView profile over online scoped loopback, starting from
`fa404d2bd`. A connection was already established, and filesystem caches were
not flushed. Each open reached visible answer text, but each also saw a history
request timeout.

| Milestone from click | Before | With shared calculation |
| --- | ---: | ---: |
| Bounded preview reply | 538 ms | 553 ms |
| First nonempty answer visible in the viewport | 2,136 ms | 2,229 ms |
| Last round-index reply | 17,244 ms | 5,564 ms |

The live conversation changed between observations (78 vs. 59 indexed rounds),
so neither column is a controlled estimate of an end-to-end speedup. The CPU
profiles point in the expected direction for the specific work removed:
`joinRoundReviewEvents`, `netEditStats`, and `myers` together accounted for 209 ms
of self samples before, compared with 2 ms after, across those different index
loads. Treat the difference as qualitative, not as a count of milliseconds
saved. The synthetic benchmark is the controlled result. These measurements do
not establish the sub-second long-session or the sub-100 ms short-session
target; they do not measure production, CLI, or a connection to a different
machine.
