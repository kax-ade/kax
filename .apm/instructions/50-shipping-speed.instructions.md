---
description: Worktree + PR is the only way onto main; review before the PR; what to run, when to merge, and the housekeeping merging quickly skips
---
## Worktree, review, PR — every change, no exceptions

Three things are always true of a change that lands on `main`, whatever its size:

1. **It was built in a worktree, on its own branch.** Never edit or commit on `main` in the
   primary checkout. Start with `EnterWorktree` (or `git worktree add`), do the work there, and
   leave the primary checkout alone — other sessions share it, and a commit made there lands on
   whatever branch they happen to have checked out.
2. **It was reviewed before the PR was opened**, using the loop above: your own pass, then one
   independent pass from another provider (or a fresh session of your own when every different
   provider is unavailable), then triage of every finding. The PR description says which route was
   used.
   A PR opened before that review is a draft, not a PR.
3. **It reached `main` through a pull request, merged by `gh pr merge`.** No direct pushes to
   `main`, no local fast-forwards, no `git push origin HEAD:main`.

## Automatic version bumps on PR merge

Releases ship directly from `kax-ade/kax` (via `.github/workflows/release.yml`, running on
GitHub official hosted runners) starting at `0.3.0`.

Before merging a PR to `main`, **evaluate the scope of changes since the latest version**
(comparing `git log` since the last version bump/tag against the version in
`packages/client/src-tauri/tauri.conf.json`):

- **Bump the version automatically in the PR** whenever the change (alone, or combined with
  unreleased commits since the last version) is large enough to represent a meaningful user-visible
  update — e.g., a new feature, a substantial UX or protocol improvement, a breaking change, or a
  significant batch of bug fixes. Use numeric `MAJOR.MINOR.PATCH` only (`0.3.x` patch for notable
  fixes/incremental features, `0.4.0` minor for major milestones/breaking updates).
- **Skip bumping** for small bug fixes, internal refactors, test-only changes, docs-only edits, or
  CI tweaks that do not warrant a new version on their own.
- **How to bump cleanly** (every step in the same PR before merging):
  1. Stamp all three manifests together:
     `node packages/client/scripts/stamp-version.mjs --version <X.Y.Z>`
  2. Refresh workspace Cargo lockfiles without moving external deps:
     `(cd crates && cargo update -w --offline)` and `(cd packages/client/src-tauri && cargo update -w --offline)`
  3. Add a matching `## [<X.Y.Z>] — YYYY-MM-DD` entry at the top of `CHANGELOG.md` summarizing the
     changes since the previous version, and verify with `pnpm check:changelog`.
  4. Verify `node packages/client/scripts/stamp-version.mjs --version <X.Y.Z> --check` passes.

## Shipping speed (current phase)

Development speed is the priority right now, so the bar to merge is deliberately low. This
**overrides** any superpowers skill that says to wait for green CI — it does **not** relax the
three rules above:

- **Merge as soon as the PR is conflict-free — do not wait for CI.** Open it, confirm
  `mergeable=MERGEABLE`, merge. The checks keep running against `main` afterwards. If GitHub
  refuses the merge for a pending *required* check, that is branch protection rather than this
  rule; say so instead of waiting silently.

### Run the local suites — they are cheaper than being wrong

The whole local test surface is about **eighty seconds**, measured on 2026-08-18:

| suite | command | wall clock |
|---|---|---|
| Rust workspace, 2,174 tests | `cd crates && cargo test --workspace --locked --no-fail-fast` | **44s** |
| Every TS package + Go | `pnpm test` | **32s** |
| Go alone | `cd services/api && DATABASE_URL=… go test ./...` | **5s** unset, **~7m** against Postgres |
| Playwright e2e (the one genuinely slow suite) | `pnpm --filter @kax/client test:e2e` | **77s** |
| Lint, TypeScript (ESLint) | `pnpm lint` | **11s** |
| Lint, Go (`gofmt` + `staticcheck`) | `pnpm lint:go` | **4s** |
| Lint, Rust (`rustfmt` + `clippy -D warnings`) | `pnpm lint:rust` | **8s** warm |

The three lint commands are the local lint floor (#737). A lint you decide
against at one site takes a disable **with a reason** — `// eslint-disable-next-line <rule> --
why`, `#[allow(clippy::…)] // why`, `//lint:ignore <check> why` — and ESLint fails on a disable
that no longer suppresses anything. A lint that points at a real bug is fixed or filed, never
silenced. The lint timings were measured on 2026-09-25, on macOS.

`pnpm lint:rust` covers both Rust trees: `crates/` and the Tauri shell
(`packages/client/src-tauri`). Source CI formats both trees and runs Clippy on the Rust workspace.
Run the local lint command on the relevant platform to check Tauri shell code with Clippy.

So do not spend thought on selecting a minimal subset — running everything costs less than
deciding what to skip, and far less than a red `main`. Skip only the e2e run when your change
cannot reach the GUI.

**The Go suite's 5s is the number for a run that proved almost nothing.** Most of
`services/api`'s tests need Postgres and *skip* without `DATABASE_URL`, printing `ok` — which has
already cost this repo one bad merge. Export it (dev stack:
`DATABASE_URL='postgresql://kax:<pw>@127.0.0.1:15433/kax'`, password in the gitignored
`deploy/.env`) and the same command takes about seven minutes and actually exercises the schemas.
Two newer packages, `internal/db`'s `MigrateFS` cases and all of `internal/registry`, **fail**
rather than skip when it is unset, deliberately — so a bare `go test ./...` in `services/api` is
red now, and that red is the variable, not your change. The object-store round trips additionally
want `KAX_ARCHIVE_S3_TEST=1` with the `S3_*` credentials, and skip loudly without them.

Two facts about the Rust suite worth knowing before you read its output:

- **`cargo test --workspace` is red by default.** Twenty-nine tests hard-fail when
  `KAX_GO_RELAY_BIN` is unset: eighteen in `crates/kax-relay-client/tests/live_relay.rs` and
  eleven in `crates/kax-forwarder/tests/live_relay.rs`. That is by design — a suite that silently
  skips is worse than one that shouts. Either build the relay
  (`cd services/api && go build -o $TEMP/kax-relay.exe ./cmd/kax-relay`) and point the
  variable at it, or set `KAX_LIVE_RELAY=skip` to opt out deliberately. Do not read those
  twenty-nine failures as your change breaking something.
- **`KAX_LIVE_RELAY=skip` checks nothing.** Each of those tests then reports `ok` in 0.00s and
  prints "SKIPPED … Nothing was checked". It is for a local inner loop only. No workflow sets it:
  every CI job that runs the workspace builds the relay and sets `KAX_GO_RELAY_BIN` instead.
- **The build dominates, not the tests.** A no-op `cargo test` still spends **12s** on freshness
  checks; editing `kax-protocol` rebuilds fifteen crates in **41s** before a single test runs.
  If an inner loop feels slow, it is the compiler, and narrowing `-p` is what helps.

Two things this does *not* relax:

- New or changed behaviour still needs a test that **fails without the change**. Break the code,
  watch it go red, put it back. A suite you never falsified proves nothing.
- **Watch the run you merged.** A red `main` blocks everyone, so if your merge breaks it, fix
  forward or revert straight away rather than leaving it for whoever notices next. This is the
  guardrail the entire merge-early policy rests on: PRs merge in a median of **0.9 minutes**
  against a CI median of **23 minutes**, so CI is a report you read afterwards, never a gate that
  stopped you. Nothing in this repo can block a bad merge — required status checks return `403`
  on this plan — which means the rule above is the only thing standing between a broken commit
  and everyone else's afternoon.

And one piece of housekeeping that merging quickly makes easy to skip:

- **Delete the worktree once its PR is merged.** `git worktree list` shows what is still around;
  `git worktree remove <path>` then `git worktree prune` clears it. Leaving it costs more than
  disk: a merged worktree pins a dead branch, keeps a whole `node_modules`/`target` tree, and
  reads to the next session exactly like work still in progress. This is not hypothetical
  tidiness — seven stale worktrees were holding **51 GB** on 2026-08-18, beside a 67 GB
  `crates/target`, on a disk that was 90% full.

  **A merged branch does not mean an empty worktree, and `--force` is not the answer to being
  told so.** `remove` refuses while anything is uncommitted; that refusal is the check working.
  Read what it found first — both worktrees that prompted this rule sat on merged branches and
  still held live edits, one of them three modified files under `crates/`. Reach for `--force`
  for build output you can regenerate, never to get past a diff you have not looked at.
