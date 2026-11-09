# G22 validation

Worktree: `feat/zero-game-asset-catalogue`, stacked on core G13 `b97303e677008bdf559c3a7e07d4442915702374`.
Plugin branch: `feat/game-asset-catalogue`, stacked on G13 plugin `1e006f75b677e435cec2a535f4b87ed71b416235`.
Reference docs were read only from `gear-zero-desktop@39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`;
no reference implementation was copied. No interactive desktop/daemon process was changed.

## Completed checks

- Game Design plugin: **87 passing** real-file, framed child-process IPC and DOM tests. Covers
  original-shape/unknown-field preservation, source/game CAS, explicit Final/Placeholder semantics,
  baseline evidence, incomplete scans, dot/parent/public URL/glTF literal references, scoped immutable
  pages, requirement-reference freshness, links/hardlinks/traversal, strict import chunks and accepted
  digests, maximum 4 MiB import, exclusive publish, retained trash/restore, and UI draft/preview guards.
- Full client: **565 files, 8,218 passing / 32 existing skips**, two workers. Includes the actual
  catalogue daemon test and host authorization/composer tests. No providers or sends were invoked.
- All other TypeScript workspace projects plus protocol Go conformance: **34 projects passed** in
  the complete `--no-bail` run. Earlier runs stopped on an Unreal log-result race and an Unreal asset
  export timeout; focused reruns passed 14/14 and 9/9 respectively, and the complete rerun passed.
- Go API: uncached `DATABASE_URL=… go test -count=1 ./...` passed against real isolated PostgreSQL
  on port 15440. Optional object-store tests remain subject to their documented S3 credentials gate.
- TypeScript typecheck, ESLint, Go gofmt/staticcheck, both Rust formatting checks and exact workspace
  plus Tauri `cargo clippy --all-targets --all-features --locked -- -D warnings`: passed.
- Complete client production build and plugin frame/service packaging: passed. The usual large-chunk
  warning and Tauri's unpopulated packaging-sidecar warning remain; this was not an installer build.
- Fresh CLI built from this worktree with all own Rust sources/manifests/locks touched first, shared
  target, `CARGO_INCREMENTAL=0`, two build jobs. The actual packaged catalogue test passed through
  that daemon: authorization, project-backed reads, Final exclusion, CAS, unknown fields, baseline,
  staged import, trash/restore and plugin disable refusal.

The first Rust workspace run completed 138 targets / 5,173 passing / 42 ignored without assertion
failures, then stalled in macOS `dyld_start` before zero-test idle_footprint startup. An isolated inode
and signature verification stalled too; only owned test/diagnostic processes were stopped. A later
exact idle harness recheck exited normally. The warmed full rerun again completed the same
138 targets / 5,173 passing / 42 ignored and stalled before that harness started. Both workspace
attempts were stopped with exit 130; remaining targets are unverified. This is explicitly partial
workspace evidence, not a full Rust pass. Both exact Clippy checks and formatting passed between
the two workspace attempts. The final freshly built CLI copy also timed out during a bounded
20-second `--version` probe in the same loader failure; that probe was stopped and reaped. After
startup recovered, the same worktree-built copy passed a bounded 15-second version probe immediately.

An earlier final browser attempt stalled before any product assertion; bounded preflights of
installed Chrome, full cached Chromium 1248 and headless builds 1248/1243/1234 also timed out before
startup. Only owned test processes were stopped. After macOS startup recovered and the browser
slot was released to G22, the final-source focused run passed **all eight catalogue and Game Design
cases in 10.4 seconds**, exit 0, with two workers on isolated port 3184. It covers unsent composer
insertion, Final exclusion, dark/light requirements and files, narrow Details button widths,
retained conflict drafts, and existing Game Design save/reference behavior. Fresh dark/light,
requirements, files, narrow and conflict catalogue screenshots plus Design metadata/reference
screenshots were inspected; final labels and layout rendered correctly. The folder-retention,
game-rebase and preview-integrity corrections additionally pass 16 DOM tests, all 87 plugin tests
and the full client suite including real daemon integration. No broad browser suite was rerun for
G22. The stacked PRs remain drafts pending the remaining native targets. The owned browser/server
exited, port 3184 was free, and the browser slot was explicitly released afterwards.

## Regression evidence

The source CAS, Final exclusion, import ordering and destination collision guards were each removed
briefly; their targeted tests failed, then the code was restored. The folder retention, cross-game
rebase, preview invalidation and preview-envelope guards were similarly falsified individually.
Public asset browser URL recognition and clearing adopted state declarations each had an observed
red test before the corresponding correction. Final plugin tests pass with the restored guards.

## Review and remaining boundaries

See [plan review](./plan-review.md) and [code review](./code-review.md). Claude returned HTTP 503;
two fresh Codex inline passes provided nine concrete findings, all confirmed, fixed and verified.
The final optional follow-up stalled on API reconnects and was stopped; it is not counted as a
completed review. Reviewer scope was limited to supplied inline artifacts and no reviewer ran tests.

The service coordinates cooperative local edits; portable Node APIs do not sandbox a hostile OS
owner racing path components/final mutation. Static references are recognized evidence, not runtime
integration. Final is explicit. Drafts remain unsent; no upload, paid generation or provider call runs.
