---
description: Which language belongs in which top-level directory, and which packages are permanent
---
## Languages: where each one belongs

**Rust on the machine side, Go on the server side, TypeScript in the front end**, with Zod as
the schema source of truth. The top-level directory names the language of what ships from it:
`services/` is Go, `crates/` is Rust, `packages/` is TypeScript. Two things inside
`packages/` are not TypeScript and are meant not to be — `packages/protocol/go` (the Go
conformance runner for the emitted schema artifacts) and `packages/client/src-tauri` (the
Rust Tauri shell). The TypeScript packages cover the front ends, shared protocol and
browser libraries, and the supervised Node host for the Claude Agent SDK.

- **`services/api/`** — Go. The deployed services are `cadre-api`, `cadre-relay` and
  `cadre-registry`. This module also contains `cadre-loadgen` for relay load tests.
  It lived at `packages/api` until 2026-08-17, which is why older commits and specs say so.
- **`crates/`** — Rust. A 21-crate workspace: the daemon (`cadred`, `cadre-daemon`), the
  CLI (`cadre-cli`), the vendor drivers, and the shell/fs/vcs/archive/webrtc subsystems. This is
  what ships; the desktop app bundles the `cadre` binary as a sidecar. Tested with
  `cd crates && cargo test --workspace --locked --no-fail-fast`.
- **`packages/adapter/`** — TypeScript, and **permanent** for the same reason `transport` and
  `crypto` are. It is *only* what a browser executes to render an archived session, because
  `packages/client/src/crypto/archive-reader.ts` decrypts one **in the page** with the viewer's
  own key and has to render it — the archive is end-to-end encrypted, so no server can normalize
  it, and there is no Rust in a plain browser tab. That means two entry points, one per vendor:
  `normalizeClaudeTranscript` and `normalizeCodexRollout`. An archive is the vendor's transcript
  file copied verbatim, and a Claude transcript is a **DAG** — rewinds leave abandoned drafts
  beside the prompt that was really sent — so the Claude side is the thread reconstruction
  (`ClaudeThread`) and the transcript normalizer behind one entry point, deliberately: offering
  either half alone would only offer two ways to reproduce #197. `normalizeClaude` is still here
  but is the *Agent SDK* normalizer, not an archive one; nothing outside the package calls it.
  The vendor drivers that *launched* Claude and Codex are gone: ported to `crates/cadre-adapter`.
- **`packages/client/`, `packages/web/`** — TypeScript. The desktop and browser front ends.
  The Tauri shell has its own Cargo manifest and lockfile and uses path dependencies on
  `cadre-protocol` and `cadre-transport`.
- **`packages/assistant-ui-base/`** — TypeScript. Base UI rendering for the client’s
  assistant-ui runtime.
- **`packages/claude-host/`** — Node.js. The supervised Claude Agent SDK host.
- **`packages/protocol/`** — TypeScript, and **permanent**. Zod is the authoring format; the
  Go and Rust types are generated from the JSON Schema it emits. Never hand-edit
  `crates/cadre-protocol/src/generated.rs` — regenerate.
- **`packages/transport/`, `packages/crypto/`** — TypeScript, and **permanent** despite having
  Rust twins. The client also runs in a plain browser where no Rust exists in the page, so
  these are the client half of the wire. Deleting them "to finish the port" breaks browser mode.

The GUI's daemon-backed suites drive the **real `cadre` binary** out of process
(`packages/client/src/test-support/rust-daemon.ts`), so `pnpm test` and the Playwright e2e run
need `cargo` on PATH. They build it on demand and fail loudly without it rather than skipping.

**Set `CADRE_TEST_BINARY` to skip that build** when you are working on the front end and the
binary you point it at was **built from the `crates/` tree as it stands now**. Seven test files and
sixteen of the client's 1,773 cases use the daemon, but the `cargo build` that serves them is
**9.1s of the suite's 20s** — 45% of the wall clock — and it rises to 13s whenever a shared crate
like `cadre-protocol` was edited. Point the variable at a binary you already built:

```sh
CADRE_TEST_BINARY=$(pwd)/crates/target/debug/cadre.exe pnpm --filter @cadre/client test
```

**Recency is the rule, not authorship.** "I did not edit `crates/`" proves nothing: pulling `main`
invalidates the binary just as surely, and so does another session's uncommitted edit in a shared
checkout. The variable makes that failure **silent** — nothing compares the binary to the tree, so
a stale daemon's failures read as broken product code rather than as a stale artefact.

So the check is *"is any source newer than the binary"*, which needs a comparison rather than a
timestamp you eyeball:

```sh
# prints a path if the binary is stale; silence means it is safe to reuse
find crates -name '*.rs' -newer crates/target/debug/cadre.exe -not -path '*/target*' -print -quit
```

Leave the variable unset whenever that prints anything, or whenever you are unsure — the rebuild is
the point, and it costs seconds against a misdiagnosed red run.

**A running daemon locks the binary, and the on-demand rebuild fails rather than skipping.**
`cargo build` reports `failed to remove file … cadre.exe: Access is denied. (os error 5)` and the
suite dies in `globalSetup`. That is *usually* a live `cadre` process — confirm it rather than
assume, by matching a `Path` against the binary cargo was replacing:

```sh
powershell -NoProfile -Command "Get-Process cadre -ErrorAction SilentlyContinue | Select Id,StartTime,Path"
```

It is very often **another session's daemon**, so do not kill it reflexively. Build somewhere else
instead — note the subshell, without which `$(pwd)` would resolve to `crates/crates/…`:

```sh
(cd crates && cargo build -p cadre-cli --target-dir target-unlocked)
CADRE_TEST_BINARY=$(pwd)/crates/target-unlocked/debug/cadre.exe pnpm --filter @cadre/client test:e2e
```

That alternate target is **not durably fresh** — it is subject to the same recency rule as any
other prebuilt binary, so rerun the build every time rather than reusing yesterday's.

One name trap left: `@cadre/api` (now `services/api`) is Go, not TypeScript.
