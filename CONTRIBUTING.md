# Contributing to CADRE

Read [DESIGN.md](./DESIGN.md) first. It is the architecture of record: §4 names
the components, §11 tracks the phased build plan and the gaps we have
deliberately deferred. Most "why is it like this?" questions are answered there,
and proposing something §11 already rejected wastes your time and ours.

This page has two parts. Everything up to the [maintainer appendix](#maintainer-appendix) is for
anyone sending a change: how to build, test and open a pull request, and the rules a PR is held to.
The appendix is for the core team: the shared dev pair, the CI fleet, versions and releases, the
project board, and the agent instruction files.

[CLAUDE.md](./CLAUDE.md) and [AGENTS.md](./AGENTS.md) are instructions for AI coding agents
working in this repo. You do not need to read them to contribute: everything a human contributor
needs from them is on this page. They are generated, so do not edit them directly: see
[Editing CLAUDE.md and AGENTS.md](#editing-claudemd-and-agentsmd).

Using the product rather than changing it? Start at the [README](./README.md) and
[docs/install.md](./docs/install.md) instead.

## The short path: build, test, open a PR

1. **Install the toolchains**: Node ≥ 22 with pnpm 11.5.2, Go at the version
   `services/api/go.mod` declares, and a Rust toolchain. [Getting set up](#getting-set-up) says
   why each one is needed.
2. **Clone, build and test:**

   ```sh
   pnpm install
   pnpm build
   pnpm test
   cargo test --manifest-path crates/Cargo.toml --workspace --locked --no-fail-fast
   ```

   `plugins/` is a **private** submodule, and you do not need it: without it every step above
   still succeeds, and each step that needs the bundled plugins skips and says so. See
   [Without `plugins/`](#without-plugins).

   The Rust suite is red by default until you point it at a relay or opt out; see
   [Run everything](#run-everything-it-is-cheaper-than-choosing) before you read its output.
3. **Make the change on a branch off `main`**, with a test that fails without it.
   [Repository layout](#repository-layout) says where things live.
4. **Run the suites and the lint floor** listed in
   [Run everything](#run-everything-it-is-cheaper-than-choosing).
5. **Commit** in [Conventional Commits](#commits) form, signed.
6. **Open a pull request** and fill in the template: [Pull requests](#pull-requests) says what
   reviewers will hold you to. Rebase onto `main` before it merges; see
   [Getting set up](#getting-set-up) for why.

The rest of this part is reference for those steps.

## Repository layout

**Rust on the machine side, Go on the server side, TypeScript in the front end**, with Zod as the
schema source of truth. The top-level directory names the language of what ships from it:

| Directory | Language | What it is |
| --- | --- | --- |
| `crates/` | Rust | A seventeen-crate Cargo workspace: the engine (`cadred`, `cadre-daemon`), the CLI (`cadre-cli`), the vendor drivers (`cadre-adapter`, `cadre-acp`), the wire (`cadre-protocol`, `cadre-transport`, `cadre-relay-client`, `cadre-forwarder`, `cadre-webrtc`, `cadre-crypto`) and the shell/fs/vcs/archive/plugin subsystems. **This is what ships**: the desktop app bundles the `cadre` binary as a sidecar. |
| `services/api/` | Go | Both server binaries, `cadre-api` (identity, accounts, the org model) and `cadre-relay` (the machine plane, presence, forwarding). The self-host stack that runs them is `deploy/`. It still carries a `package.json`, so `pnpm build`/`test`/`typecheck` reach it. |
| `packages/client/` | TypeScript | The desktop GUI: React in a Tauri 2 shell. `packages/client/src-tauri` is the Rust shell, a standalone crate outside the `crates/` workspace. |
| `packages/web/` | TypeScript | The browser sign-in pages the relay serves: `/login`, `/register`, `/verify`, `/device`. |
| `packages/protocol/` | TypeScript | **The schema source of truth**, authored in Zod. It emits JSON Schema, and the Go and Rust types are generated from that. Never hand-edit `crates/cadre-protocol/src/generated.rs`: regenerate it. `packages/protocol/go` is the Go conformance runner for the emitted schema. |
| `packages/transport/`, `packages/crypto/` | TypeScript | The client half of the wire and of the end-to-end crypto. |
| `packages/adapter/` | TypeScript | Only the transcript normalizers a browser runs to render an archived session in the page (`normalizeClaudeTranscript`, `normalizeCodexRollout`). The drivers that launch Claude and Codex are in `crates/cadre-adapter`. |
| `plugins/` | TypeScript | The official plugins, bundled with the desktop app. **A git submodule** of [AlayaGear/gear-cadre-plugins](https://github.com/AlayaGear/gear-cadre-plugins) (private): plugin changes are made there, and arrive here as a bump of the pinned commit. |

**`protocol`, `transport`, `crypto` and `adapter` are permanent, despite having Rust twins.** The
client also runs in a plain browser, where no Rust process exists in the page, so these are the
browser's half of the wire. Deleting them "to finish the port" breaks browser mode. `adapter` is
permanent for a related reason: an archive is end-to-end encrypted, so no server can normalize it,
and the page has to render it after decrypting it with the viewer's own key.

The TypeScript relay, CLI and daemon that older commits and specs describe have each been deleted
(the relay on 2026-08-16, `packages/cli` in #174, `packages/daemon` in #202). `services/api` lived
at `packages/api` until 2026-08-17, so a spec that says `packages/api` means `services/api`, and
`@cadre/api` is Go, not TypeScript. [DESIGN.md §12](./DESIGN.md#12-tech-stack-summary) is the
record of why.

`docs/superpowers/` is **dated design history**, not current documentation: see its
[README](./docs/superpowers/README.md).

## Getting set up

Three toolchains, because the repo is three languages:

- **Node ≥ 22** and **pnpm 11.5.2** (pinned via `packageManager`) — the front end, the schema,
  and the build scripts.
- **Go**, at the version `services/api/go.mod` declares, for `services/api` — the two server
  binaries. `pnpm build`, `pnpm test` and `pnpm typecheck` all run into that package, so this is
  not optional. Moving that version is a maintainer task: see
  [The Go toolchain pin](#the-go-toolchain-pin).
- **A Rust toolchain** for `crates/` (the engine and the CLI, which is what ships) and
  `packages/client/src-tauri` (the Tauri shell). The client's daemon-backed test suites drive the
  **real `cadre` binary** out of process (`packages/client/src/test-support/rust-daemon.ts`), so
  `pnpm test` needs `cargo` on `PATH`: it builds the binary on demand, and fails loudly without it
  rather than skipping.

```sh
git submodule update --init plugins   # maintainers only: once per clone, and in every new worktree
pnpm install
pnpm build        # pnpm -r build (go build ./... for services/api)
pnpm test         # pnpm -r --workspace-concurrency=1 test
pnpm typecheck    # tsc --noEmit, and go vet ./... for services/api
```

### Without `plugins/`

`plugins/` is a git submodule of the private
[AlayaGear/gear-cadre-plugins](https://github.com/AlayaGear/gear-cadre-plugins), so an outside
contributor's clone has an empty `plugins/` (#740). That is supported. Install, build and the test
suites run without it, and the bundled plugins are left out, each with a line that starts
`[cadre] plugins/ is not checked out` and names `git submodule update --init plugins`:

- the client typechecks without the plugin-dependent files, and the frontend build includes no bundled plugin frames
  and no scenario harness;
- vitest skips the plugin-dependent test files (it prints how many), and cases about the bundled
  plugins themselves are reported as skipped;
- the Playwright e2e suite does not run at all, since every spec drives the plugin-built harness;
- `cadred` builds without the 3D Previewer's scene helper, and its plugin-reading tests return
  early and report `ok` having checked nothing. A `cargo:warning` on every such build says so;
  `cargo test -- --nocapture` shows a `SKIPPED <test> … nothing was checked` line per test;
- `pnpm check:third-party-notices` is skipped, and regenerating the file is refused.

Desktop packaging requires the complete core set, including local installers. Core, Git and GitHub
must be present in `plugin-bundles/`; Claude, Codex and Gemini are embedded in the daemon. The
packer refuses a missing core package, and the Tauri release build independently checks the resource
mapping, manifests and declared core files. Debug installers also validate the core bundle before
bundling, while ordinary debug development and tests can use empty resource placeholders.
A checkout without the private submodule can develop
and test the frontend, but cannot package a desktop installer.

A skip is not a pass, so CI never takes this path. **`CADRE_REQUIRE_PLUGINS=1`** makes a missing
`plugins/` fail every one of those steps instead. Every workflow that fetches the submodule sets
it, and `pnpm check:env-gates` fails if no workflow does (it checks for an assignment, not one per
workflow). Independently of the variable, a `plugins/` holding packages but no plugin manifest is
refused as partly checked out; a populated checkout missing a core package is refused by the plugin
builder and desktop packer. An **official build** — one
with `CADRE_UPDATE_FEED_URL` set, as in #1401 — requires the plugins the same way. Maintainers
should fetch the submodule; set the variable locally too if you want the old refusal back.

**A checkout installed before October 2026 needs one clean reinstall.** The Claude Agent SDK lists
its own ~217 MB native `claude` as a per-platform optional dependency. CADRE never runs it (the
host always passes the machine's own `claude`), so `pnpm-workspace.yaml` now tells pnpm not to
install those packages. An ordinary `pnpm install` on an older checkout says "Already up to date"
and leaves the old directory in place, and
`packages/claude-host/test/no-bundled-binary.test.mjs` then fails naming it. Fix it once:

```sh
rm -rf node_modules packages/*/node_modules && pnpm install --frozen-lockfile
```

The Go suites skip the database-backed cases when `DATABASE_URL` is unset, so
`pnpm test` passes on a machine with no Postgres. To run them, against the dev stack's
Postgres - `deploy/docker-compose.dev.yml` is what publishes it on `127.0.0.1:15433`; the base
compose file publishes no port:

```sh
cd services/api
# The password lives in deploy/.env, and that is its only home: nothing on the Go
# side reads a .env file, so this is an environment variable you export rather than
# a file you create. A `services/api/.env` would be a file that looks configured
# and is never read.
export DATABASE_URL="postgresql://cadre:<POSTGRES_PASSWORD>@127.0.0.1:15433/postgres"
go test -p 1 -count=1 ./...
```

Two rules, both learned the hard way:

- **Point it at a throwaway database, never `cadre`.** That is the dev stack's
  live database, and it holds your account, workspace and machine auth keys. The
  suites do not use the database you name for anything but `CREATE DATABASE`
  — each one makes and drops its own `cadre_api_test_*` — which is why the
  DSN above ends in `postgres`.
- **Pass `-p 1`.** Parallel packages exhaust Windows' ephemeral ports and the
  suite fails with a misleading `connectex: Only one usage of each socket address`
  that looks like Postgres refusing connections. If it happens anyway, the ports
  are still in `TIME_WAIT` from the last run; wait a couple of minutes.

One TypeScript suite is opt-in the same way, and for the same reason: it needs a
**Go relay**, not a database. `packages/transport/src/relay-ws-socket.go.test.ts` drives
the client the desktop app and the browser ship against a real `cadre-relay`, and it is
gated so that `pnpm test` still passes with no Go toolchain:

```sh
GO_RELAY_CONFORMANCE=1 pnpm --filter @cadre/transport exec vitest run src/relay-ws-socket.go.test.ts

# or reuse a relay you already built, skipping the ~20s `go build`
GO_RELAY_CONFORMANCE=1 CADRE_GO_RELAY_BIN=/path/to/cadre-relay \
  pnpm --filter @cadre/transport exec vitest run src/relay-ws-socket.go.test.ts
```

CI runs it in the `relay wire conformance (ts client vs go relay)` job, which is new: for
months nothing set that variable, so all eleven tests skipped everywhere while the job stayed
green (#245). `pnpm check:env-gates` is what stops that recurring — it fails if a test file
reads an environment variable that
[`scripts/check-test-env-gates.mjs`](./scripts/check-test-env-gates.mjs) does not declare, or if
a variable declared as a *gate* is never assigned its enabling value by a workflow. **A comment
mentioning it does not count**, and neither does assigning it something else. If you add a gated
suite, declare it there; if the gate means "runs nowhere unless set", wire a workflow up too.

That check covers three scopes and no more: TypeScript test files under `packages/`, Rust
**integration** tests under `crates/*/tests/`, and `*_test.go` under `services/`. Rust unit tests
inside a crate's `src/` (where an `env::var` is usually production configuration), test-support
helpers, and reads a regex cannot follow — an alias, a computed key, a gate decided in an imported
helper — are outside it. The script's header states this in full; a green run means *a gate added
the ordinary way cannot skip in silence*, not *this repo has no unsatisfied gates*.

The browser sign-in pages (`packages/web`) have a Playwright suite that drives a **real
`cadre-api`**, because the question it answers -- does registration from a browser complete
against a relay with `ALTCHA_HMAC_KEY` set? (#745) -- is one a stubbed `fetch` cannot answer. It
needs the same throwaway Postgres as above, Go on `PATH`, and a Playwright Chromium. It is not
part of `pnpm test`, and it **fails** rather than skips without `DATABASE_URL`:

```sh
export DATABASE_URL="postgresql://cadre:<POSTGRES_PASSWORD>@127.0.0.1:15433/postgres"
pnpm --filter @cadre/web test:e2e

# or reuse a cadre-api you built from this tree, skipping the `go build`
CADRE_API_BIN=/path/to/cadre-api pnpm --filter @cadre/web test:e2e
```

It creates and drops its own `cadre_web_e2e_*` database, as the Go suites do. CI runs it as a
step of the `client e2e (playwright)` job, which provides the Postgres service.

`pnpm test` runs the packages one at a time on purpose. Run unbounded, pnpm
starts every suite at once and each spawns a Vitest worker thread per
core; on Node 26 that reliably crashes Node's own ESM/CJS module loader
(`FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal`, or an access violation)
part-way through a run whose tests all passed. Serialising costs ~15s and
makes the result mean something. Full detail is in
[`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

CI runs the same three commands on every pull request and on pushes to `main`, plus the
Playwright client suite and **two** separate Rust jobs: `cargo test --workspace --locked
--no-fail-fast` for the daemon port (`crates/`), on every event; and `cargo test --locked` for
the Tauri shell (`packages/client/src-tauri`), on the events that change it. The shell is a
Windows job, so [`.github/workflows/tauri-shell.yml`](./.github/workflows/tauri-shell.yml)
triggers on `paths: packages/client/src-tauri/**` rather than on everything — which covers this crate,
because it has no `path =` dependencies and nothing else depends on it, so nothing else in this
repository's tree is in its build graph. The workflow's own header lists what that filter still
cannot see. Until issue #356 that job was dispatch-only and
the paragraph you are reading was wrong: a Rust file that did not parse reached `main` with
every job green (#349).

To reproduce those two jobs locally, run them exactly as CI does. Keep `--locked`: without it
Cargo may quietly update the lockfile, and CI will then reject what passed for you.

```sh
# Run from the repo root. `--manifest-path` rather than `cd`, so these work in
# any shell -- both paths are relative to the root, and PowerShell 5.1 rejects
# the `(cd x && ...)` form outright.
cargo test --manifest-path crates/Cargo.toml --workspace --locked --no-fail-fast
cargo test --manifest-path packages/client/src-tauri/Cargo.toml --locked
```

It also runs `go test -p 1 -count=1 -v ./...` against a throwaway Postgres and
Redis — the `go (database-backed)` job — so the cases that skip above are gated
too, and it fails if any of them skips rather than letting the silence read as a
pass. That means a database-backed test you write is enforced on every PR, and
that a local run with `DATABASE_URL` unset is a smaller check than CI's, not the
same one.

**Rebase before you merge.** A separate workflow,
[`.github/workflows/base-freshness.yml`](./.github/workflows/base-freshness.yml),
fails a PR whose branch does not contain the tip of its base. A green tick only
covers the base as it stood when the run happened, and this repo has twice merged
two independently green PRs into a broken `main` (#76/#78, #106/#107). The fix it
asks for is `git rebase origin/main && git push --force-with-lease`; if a PR
genuinely does not need it, the `ci:stale-base-ok` label says so on the record.
Neither that job nor the other five are *required* checks — GitHub gates those
behind a paid plan for private repos — so all of them are signals for whoever
presses merge rather than locks.

The desktop GUI renders in a Tauri webview, so you cannot eyeball it directly.
To see a change, run `pnpm --filter @cadre/client screenshots` and open the PNGs
in `packages/client/screenshots/`; to test it, `pnpm --filter @cadre/client
test:e2e`. Full guide: [docs/gui-dev-framework.md](./docs/gui-dev-framework.md).

**Build before you trust a test.** The client loads `@cadre/protocol` from
`dist`, so a stale build makes the app behave like older code and can make a
verification pass report green for the wrong reason.

### Run everything: it is cheaper than choosing

The whole local test surface takes a couple of minutes, so do not spend thought on picking a
minimal subset. Skip only the e2e run when your change cannot reach the GUI.

| Suite | Command |
| --- | --- |
| Rust workspace | `cargo test --manifest-path crates/Cargo.toml --workspace --locked --no-fail-fast` |
| Every TypeScript package, plus Go | `pnpm test` |
| Go alone | `cd services/api && go test ./...` |
| Playwright e2e (the slow one) | `pnpm --filter @cadre/client test:e2e` |
| Repo checks: links, scrub, notices | `pnpm test:scripts && pnpm check:doc-links && pnpm check:public-scrub` |
| ATIF goldens against Harbor's validator (needs `pip install harbor==0.24.0`; set `CADRE_ATIF_PYTHON` to that Python) | `pnpm check:atif-harbor` |
| Lint, TypeScript (ESLint) | `pnpm lint` |
| Lint, Go (`gofmt` + `staticcheck`) | `pnpm lint:go` |
| Lint, Rust (`rustfmt` + `clippy -D warnings`) | `pnpm lint:rust` |

The three lint commands are the lint floor, and CI runs each of them. ESLint's rules and the
reason for every one it turns off are in [`eslint.config.mjs`](./eslint.config.mjs). To skip a
lint at one site, add a disable **with a reason**: `// eslint-disable-next-line <rule> -- why`,
`#[allow(clippy::…)]` with a comment, or `//lint:ignore <check> why`. ESLint fails on a disable
that no longer suppresses anything. If a lint points at a real bug, fix it or file it; don't
silence it. The one-time `rustfmt` pass is listed in
[`.git-blame-ignore-revs`](./.git-blame-ignore-revs). To have `git blame` skip it, run
`git config blame.ignoreRevsFile .git-blame-ignore-revs`.

`@typescript-eslint/no-explicit-any` is an error in non-test TypeScript. Use a real type, or
`unknown` and narrow it. When `any` is genuinely needed, for example for an untyped external API
or a generic escape hatch, add a disable with its reason. Tests (`*.test`/`*.spec` files, `e2e/`,
`test-support/` and `test/`) are exempt, and so is the `plugins/` submodule, which sets its own
lint rules.

`pnpm lint:rust` covers both Rust trees: `crates/` and the Tauri shell
(`packages/client/src-tauri`). CI runs clippy on the shell on Windows (`tauri-shell.yml`), so the
shell's macOS-only code is linted only when you run it on a Mac.

Two things about the Rust suite that are worth knowing before you read its output:

- **It is red by default.** The live-relay tests in `crates/cadre-relay-client/tests/live_relay.rs`
  and `crates/cadre-forwarder/tests/live_relay.rs` fail hard when `CADRE_GO_RELAY_BIN` is unset, by
  design, because a suite that silently skips is worse than one that shouts. Either build the
  relay (`cd services/api && go build -o /tmp/cadre-relay ./cmd/cadre-relay`) and point the
  variable at it, or set `CADRE_LIVE_RELAY=skip` to opt out on purpose. Those failures are not your
  change breaking something. With `skip` they report `ok` while checking nothing, so it is for a
  local inner loop only; no CI job sets it.
- **The build dominates, not the tests.** Editing `cadre-protocol` rebuilds most of the workspace
  before a single test runs. If an inner loop feels slow, it is the compiler, and `-p <crate>` is
  what helps.

### Skipping the client's `cargo build`: `CADRE_TEST_BINARY`

The client's daemon-backed suites build `cadre` before they run, and that build is a large share
of the suite's wall clock. Point `CADRE_TEST_BINARY` at a binary you already built, **but only
when that binary was built from the `crates/` tree as it stands now**:

```sh
CADRE_TEST_BINARY=$(pwd)/crates/target/debug/cadre pnpm --filter @cadre/client test
```

**Recency is the rule, not authorship.** "I did not edit `crates/`" proves nothing: pulling `main`
invalidates the binary just as surely. Nothing compares the binary with the tree, so a stale
engine's failures read as broken product code. Check with a comparison rather than a glance at a
timestamp. This prints a path if the binary is stale, and nothing if it is safe to reuse:

```sh
find crates -name '*.rs' -newer crates/target/debug/cadre -not -path '*/target*' -print -quit
```

On Windows the binary is `cadre.exe`. There, a running engine locks it, and the on-demand rebuild
fails with `failed to remove file … Access is denied. (os error 5)`. That is often another
checkout's engine, so do not kill it on reflex. Build into another target directory instead:

```sh
(cd crates && cargo build -p cadre-cli --target-dir target-unlocked)
CADRE_TEST_BINARY=$(pwd)/crates/target-unlocked/debug/cadre.exe pnpm --filter @cadre/client test:e2e
```

### Writing e2e specs

The Playwright suite runs `fullyParallel`. A spec whose cases share mutable state (a stored
layout, a persisted setting, a restored session) must declare `test.describe.serial`. Otherwise it
passes alone and fails beside its neighbours. Keep spec files small, too: CI shards by file, so one
87-case file is one worker however many runners are free. Scenarios for screenshots and e2e live
in `packages/client/src/scenarios/registry.tsx`, and the full guide is
[docs/gui-dev-framework.md](./docs/gui-dev-framework.md).

### Styling the GUI

Colours, type sizes and label recipes come from the design tokens described in
[docs/design-system.md](./docs/design-system.md). `packages/client/src/design-tokens.test.ts`
fails on a new arbitrary pixel font size (`text-[10px]`), on a raw Tailwind palette colour
(`bg-emerald-500`), and on a hex colour inside a utility class.

## Components

One vocabulary across the board field, the labels, and the commit scope. The scope names the
**component**, not the directory or the language, so several entries do not match their
directory name — and the Rust port shares its scope with the TypeScript it replaces:

| Directory | Component / commit scope | What it is |
| --- | --- | --- |
| `packages/protocol/` | `protocol` | Shared message schema, authored in Zod (DESIGN.md §8) |
| `crates/` | *per crate* | **The machine side.** Takes the scope of the component the crate implements — `cadred`/`cadre-daemon` → `cadred`, `cadre-protocol` → `protocol`, `cadre-transport` → `transport`, and so on. Not a scope of its own |
| `packages/adapter/` | `adapter` | Claude + Codex normalization (§4.2) |
| `packages/transport/` | `transport` | Local WS, relay, WebRTC data path (§5) |
| `packages/crypto/` | `crypto` | E2E primitives |
| `services/api/` | `api`, `relay` | **Go.** `cadre-api` (identity, accounts, org) and `cadre-relay` (signaling, registry, presence, archives) — §4.3. Use the scope of the binary you touched |
| `packages/web/` | `web` | Browser sign-in pages: `/login`, `/register`, `/verify`, `/device` |
| `crates/cadre-cli/` | `cli` | `cadre` CLI (§4.5) — Rust; the TypeScript one is retired |
| `packages/client/` | **`desktop`** | Tauri GUI (§4.4) |
| — | `security` | Auth, keys, roles, audit (§10) |
| — | `docs` | DESIGN.md, specs, guides |
| — | `infra` | CI, `deploy/`, tooling |

Work inside `crates/` takes the scope of the component it implements, matching what is already
in the history: `feat(cadred): port the shell subsystem` for the daemon crates,
`fix(protocol): degrade an unknown enum in the generated Rust` for `cadre-protocol`. Say in the
body which side you touched when it is not obvious from the diff.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/), scoped with the
component names above:

```
fix(relay): stamp sender on every forwarded frame

Explain the why, wrapped at 72 chars. Reference DESIGN.md §N when the
change implements or alters a documented decision.
```

- **type**: `feat` `fix` `docs` `refactor` `test` `chore` `build` `ci` `perf` `style`
- **summary**: imperative, lower case, no trailing period, ≤ 72 chars

**All commits must be signed.** `commit.gpgsign=true` is expected; never pass
`--no-gpg-sign`. If signing fails, fix the signing setup rather than committing
unsigned.

Do not add any AI tool as a co-author — no `Co-Authored-By` or
`Generated with` trailers.

## Pull requests

Branch off `main`, open a PR, fill in the template. The two things reviewers
will actually hold you to:

- **A test that fails without your change.** A test that passes both before and
  after does not test what its name claims. Break the code, watch it go red,
  then fix it.
- **Pasted command output**, not a claim. "Tests pass" without the output is not
  verification.

Self-review comes first, followed by an independent pass. For agent review, try Gemini through
Antigravity CLI with `gemini-4-neon-high`, then Claude, then Codex with `gpt-6.2-sol`. Skip the provider that
implemented the change. If both alternatives are unavailable, use a fresh session of the
implementing provider and record the fallback. When review raises a finding, triage it
explicitly — confirmed, rejected with a reason, or needs a decision — and verify it against the
source before acting on it. Silently dropping a finding is indistinguishable from missing a bug.
Describe the review in the PR. For agent review, include the provider, model, and invocation.

A PR description that changes user-visible behaviour should say whether README,
[docs/install.md](./docs/install.md), [docs/user-guide.md](./docs/user-guide.md) or
[docs/known-limitations.md](./docs/known-limitations.md) needs to change with it — and change
them in the same PR. `pnpm check:doc-links` fails CI on a repo-relative link or heading anchor
that does not resolve.

## Specs

Non-trivial work gets a design doc in `docs/superpowers/specs/` named
`YYYY-MM-DD-<topic>-design.md`, committed before implementation. That directory is a dated record
([its README](./docs/superpowers/README.md)): add a new document when a decision changes, rather
than rewriting an old one. If a change
needs a decision recorded in DESIGN.md, update DESIGN.md in the same PR — a
design doc that disagrees with the code is worse than none.

## Maintainer appendix

The sections below are for the core team. An outside contributor does not need them to send a
change.

### The dev client and dev daemon

**Keep one desktop dev client and one dev daemon running together.** Always maintain
exactly one development desktop client connected to exactly one development daemon on this
machine, shared across local worktrees. Check existing process paths and ports before starting
either; reuse the existing pair, or restart it when a rebuild requires it. Leave both running
after development and rebuilds so the user can test the current app. This rule applies to the
interactive development pair; isolated test processes and unrelated production daemons are
separate.

**Restart the dev pair onto your change, every time, without being asked.** When a change is
ready for the user to see — a feature or fix built, a review round applied — restart the dev
client and dev daemon from the worktree that holds it, so the running app *is* the change. Do not
stop at screenshots or offer to do it; do it, then say which branch the pair now runs. Before
stopping the daemon, check its live sessions against **that** daemon (`cadre daemon status
--state-dir <its state dir> --json`, `activeSessions`): stopping it ends every running chat, so
with any live — or if the check fails or the count cannot be read — ask first. The worktree needs its own
`crates/target/debug/cadre` (`cargo build -p cadre-cli` in its `crates/`), because the dev client
runs the engine from its own checkout.

### The CI fleet

**This repository uses one GitHub-hosted job, and only one.** Every other job runs on the
self-hosted fleet: the Linux build runners and the Mac mini. The exception is
`cancel-closed-pr-runs.yml`, described below, which runs on `ubuntu-latest` because its whole
purpose is to clear the self-hosted queue, so it must not wait in it. The Windows jobs
(`tauri-shell.yml`, the Windows half of `nightly.yml`, `installer.yml` and the Windows row of
`packaged-smoke.yml`) target a self-hosted `[self-hosted, Windows, X64, build]` runner and are skipped until one is registered and the
repository variable `SELF_HOSTED_WINDOWS` is set to `true`. Until then the Windows code paths
have no automated coverage; run `cargo test` in `packages/client/src-tauri` and `crates/` on a
Windows machine to exercise them.

**A closed PR's runs are cancelled automatically.** When a pull request is closed, merged or not,
`cancel-closed-pr-runs.yml` cancels every run still queued, waiting or in progress whose
`head_branch` and `head_repository` are the PR's head and whose `head_sha` is one of the PR's
commits (or that lists the PR in `pull_requests`). It does nothing if the PR has been reopened or
another open PR shares the head branch. Without it, a merged PR's runs stayed in the
queue and the Linux runner worked through them while `main`'s pending `CI` run waited; on
2026-10-27 `main` went most of a day without a verdict. It never touches `main` — a run on a
branch named like the default branch is refused outright, even in a fork, and `ci.yml`'s concurrency design and `ci-verdict.yml` are
unchanged. It is a `pull_request_target` workflow so that it can cancel a fork PR's runs too, which
is safe only because it never checks out or runs PR code and reads the PR only as data inside
`actions/github-script`; keep it that way. Its token holds `actions: write` and
`pull-requests: read`, nothing else. Each run's log and job summary list what it cancelled.

### The Go toolchain pin

There is one declaration of the Go version — the `toolchain` line in `services/api/go.mod`, which
every `actions/setup-go` in `.github/workflows/ci.yml` reads — and two places that cannot read it
and so repeat it by hand: the `golang:` base image in `deploy/cadre-api.Dockerfile` and
`deploy/cadre-relay.Dockerfile`. A patch bump is therefore one edit; a minor bump is three.

### Versions

CADRE ships **one** product version — currently the `0.2.x` alpha line. This
page deliberately does not restate the exact number; `cadre --version` and the
table below say where it lives.

#### Where it is declared

Three files, because three toolchains read them and none can read another's.

| File | Read by |
| --- | --- |
| `packages/client/src-tauri/tauri.conf.json` → `version` | the Tauri bundler (installer + `.exe` metadata) and `getVersion()` in the webview |
| `packages/client/src-tauri/Cargo.toml` → `[package] version` | `cargo`; also Tauri's fallback if the config ever loses its `version` |
| `crates/Cargo.toml` → `[workspace.package] version` | every Rust crate via `version.workspace = true`, and so `CADRE_VERSION` → `cadre --version` and `daemon.info` |

The third row was a gap until #179. `packages/cli/src/version.ts` used to be the
declaration the shipped CLI reported; deleting that package left the Rust
workspace's unset `0.0.0` as what `cadre --version` printed, which made every
bug report quote the same non-build. It now carries the product version like the
other two, and the drift test in `packages/client/src-tauri/src/paths.rs` — the
only code that can read both workspaces — fails if any of the three disagree.

The web build and the scenario harness get it from `vite.config.ts`, which
*reads* `tauri.conf.json` rather than restating it — so there is nothing extra
to bump there.

**The nine `package.json` files stay at `0.0.0`, deliberately.** All are
`private`, none is published, every cross-reference is `workspace:*`, and no
code reads their version — so bumping them changes nothing a user can observe
while adding nine more files that can silently fall out of step. If you find
yourself wanting one of them to carry the version, that means something started
reading it: wire it to `CADRE_VERSION` instead.

**`crates/` needs no per-crate bump**: the workspace pins the version once in
`[workspace.package]` and every crate inherits it with `version.workspace = true`, which is why
the table's third row names the workspace manifest and not a crate.

`PROTOCOL_VERSION` in `packages/protocol/src/version.ts` is **not** the product
version and is not bumped alongside it. It is a wire-compatibility number with
its own rules (DESIGN.md §8); changing it refuses connections between peers.

#### Bumping it

1. Edit the three files above to the same value.
2. Run the gates that read them:
   ```sh
   pnpm --filter @cadre/client test      # the vite define, and Settings -> About
   cd packages/client/src-tauri && cargo test   # the drift + MSI-shape guard
   ```
   The drift guard reads `crates/Cargo.toml` through `include_str!`, so it is that one
   `cargo test` that catches all three — there is no separate gate to run under `crates/`.
3. Commit as `chore(desktop): release <version>`.

Nothing in the per-PR CI runs `tauri build`, so the Windows-installer constraint below is
enforced on every PR by the shape test rather than by bundling an MSI. The real bundler runs
when an installer is built: see [Releases](#releases).

#### What the version may look like

**Semver `MAJOR.MINOR.PATCH`, with no pre-release suffix.** The tempting
`0.1.0-preview.1` does not survive `tauri build` on Windows: the MSI's WiX
`ProductVersion` is numeric-only, so `tauri-bundler`'s `convert_version` rejects
any pre-release identifier that is not a bare number (upstream asserts
`convert_version("1.1.2-alpha.4").is_err()`). A numeric one such as `0.1.0-1`
*is* accepted, but is converted to `0.1.0.1` for the installer while the About
box still says `0.1.0-1` — two numbers for one build, which is the confusion the
version exists to prevent. Cargo accepts either; the constraint is the bundler's.

So preview iterations move the patch: `0.1.0` → `0.1.1` → `0.1.2`. WiX also caps
the fields at `255.255.65535`, which the same test enforces.

#### Reading it back

- `cadre --version` → `cadre <version> (commit <short sha>, protocol <version>, <os> native)` — the commit is the source revision the build was made from (absent for a build outside a git checkout); the last
  field names the platform the binary was built for; there is no Node under it
- Desktop app → **Settings → About**
- A running daemon → `cadre daemon status`, or the **Local daemon** block in
  Settings → Connection

### Releases

Users download releases from the public
[AlayaGear/gear-cadre-releases](https://github.com/AlayaGear/gear-cadre-releases/releases)
repository, and the release workflow lives there too, because GitHub-hosted runners are free on a
public repository. It is started by hand with the source ref to build. It builds the Windows
`.exe`, the Apple-silicon `.dmg` and the x86_64 `.AppImage` (the latter inside an `ubuntu:22.04`
container, which is what holds the glibc floor at 2.35). It publishes each build under **two**
tags: `v<version>`, kept forever, and a rolling `latest`, which exists because the update feed URL
is compiled into clients that have already shipped.

- **Unsigned for the alpha** (#743). There is no Apple or Microsoft code signing. The only
  signatures are the Tauri updater's minisign `.sig` files, which the app checks before it applies
  an update. Users verify a download against the SHA-256 digest GitHub shows for each asset;
  [docs/install.md](./docs/install.md#2-check-the-sha-256-checksum) explains how.
- **The updater is switched off in every other build.** A build made without
  `CADRE_UPDATE_FEED_URL` and `CADRE_UPDATE_PUBKEY`, which means any local build, contacts nothing.
- **`.github/workflows/installer.yml`** in this repo is a manual-only Windows build that also runs
  `pnpm --filter @cadre/client test:packaged` against the installed app. Run it from the Actions
  tab before cutting a release.

**Every release needs a [CHANGELOG.md](./CHANGELOG.md) entry first**, headed exactly
`## [x.y.z] — YYYY-MM-DD`. The release workflow refuses to publish a version without one, and fills
the GitHub release notes, the update feed's `notes`, the download site and the app's "What's new"
from it. `pnpm check:changelog` (CI) checks the file parses and covers the version in
`tauri.conf.json`; `node packages/client/scripts/changelog-cli.mjs check <version>` checks a version
you are about to publish. [docs/releasing.md](./docs/releasing.md) has the whole checklist.

Bump the version first, as [Versions](#versions) describes. The design of the updater is
[docs/superpowers/specs/2026-08-29-client-auto-update-design.md](./docs/superpowers/specs/2026-08-29-client-auto-update-design.md).

### The project board

[CADRE Development](https://github.com/orgs/AlayaGear/projects/1) is the
single view of what is in flight.

**Ownership is soft.** `Component` routes and filters; it does not reserve work.
Anyone may pick up anything — just assign yourself so two people don't start the
same thing.

`Status` columns:

| Status | Means |
| --- | --- |
| Backlog | Accepted, not yet scheduled |
| Ready | Specced enough that someone could start cold |
| In progress | Someone is actively on it (assign yourself) |
| In review | PR open, review loop running |
| Blocked | Waiting on an external dependency or decision — say what, in a comment |
| Done | Merged and verified |

`Priority` is `P0`–`P3`. `Size` is `XS` (<½ day) to `XL`; **`XL` means decompose
before starting**, not "a big ticket".

Phases use GitHub **milestones**, not a board field. The deferred items in
DESIGN.md §11 use the `tracked-gap` label and belong to no milestone — they are
known gaps, not a workstream.

#### Triage

The feature form asks for a component; the bug form does not (outside reporters cannot know
our component names), so triage infers it. Either way a form answer cannot set a label or a
board field, so triage applies both by hand:

1. Set the `comp:*` label.
2. Set the board's `Component` field to match.
3. Set `Priority`, and `Size` if the shape is clear.
4. Move `Backlog` → `Ready` once it could be started cold.

### Editing CLAUDE.md and AGENTS.md

Both are **generated** from `.apm/instructions/*.instructions.md` by
[microsoft/apm](https://github.com/microsoft/apm). An edit made directly to either one is
overwritten by the next compile, silently. Edit a source file, then recompile with the version CI
pins (`apm-cli==0.28.0`, in `.github/workflows/ci.yml`):

```sh
python3 -m venv /tmp/apm && /tmp/apm/bin/pip install apm-cli==0.28.0   # Python 3.10 or newer
/tmp/apm/bin/apm compile --force-instructions
```

The targets in `apm.yml` produce `CLAUDE.md` for Claude Code and `AGENTS.md` for Codex
and Antigravity. Use `--force-instructions` to keep the root files complete when installed
rules already exist. CI recompiles and checks the committed root files for drift.

Place shared skills under `.apm/skills/<name>/SKILL.md`. Run `/tmp/apm/bin/apm install --only apm`
to deploy skills to `.claude/skills/` for Claude Code and `.agents/skills/` for Codex and Antigravity.

When guidance applies to people as well as agents, put it on this page too. These files are for
the agents; this page is for everyone.
