---
description: Which language belongs in which top-level directory, and which packages are permanent
---
## Languages: where each one belongs

**Rust on the machine side, Go on the server side, TypeScript in the front end**, with Zod as
the schema source of truth. The top-level directory names the language of what ships from it:
`services/` is Go, `crates/` is Rust, `packages/` is TypeScript. Two things inside
`packages/` are not TypeScript and are meant not to be — `packages/protocol/go` (the Go
conformance runner for the emitted schema artifacts) and `packages/client/src-tauri` (the
Rust Tauri shell) — but neither ships on its own. All three languages are settled now: the
TypeScript relay, CLI and daemon have each been deleted in turn, so what remains under
`packages/` is the front end, the schema, and the two libraries the webview still needs.

- **`services/api/`** — Go. Both server binaries. Settled; the TypeScript relay was deleted.
  It lived at `packages/api` until 2026-08-17, which is why older commits and specs say so.
- **`crates/`** — Rust. A seventeen-crate workspace: the daemon (`cadred`, `cadre-daemon`), the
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
- **`packages/client/`, `packages/web/`** — TypeScript. The front end; stays.
- **`packages/protocol/`** — TypeScript, and **permanent**. Zod is the authoring format; the
  Go and Rust types are generated from the JSON Schema it emits. Never hand-edit
  `crates/cadre-protocol/src/generated.rs` — regenerate.
- **`packages/transport/`, `packages/crypto/`** — TypeScript, and **permanent** despite having
  Rust twins. The client also runs in a plain browser where no Rust exists in the page, so
  these are the client half of the wire. Deleting them "to finish the port" breaks browser mode.

The GUI's daemon-backed suites drive the **real `cadre` binary** out of process
(`packages/client/src/test-support/rust-daemon.ts`), so `pnpm test` and the Playwright e2e run
need `cargo` on PATH. They build it on demand and fail loudly without it rather than skipping.

**Set `CADRE_TEST_BINARY` to skip that build** when you are working on the front end and have not
touched `crates/`. Seven test files and sixteen of the client's 1,773 cases use the daemon, but
the `cargo build` that serves them is **9.1s of the suite's 20s** — 45% of the wall clock — and it
rises to 13s whenever a shared crate like `cadre-protocol` was edited. Point the variable at a
binary you already built:

```sh
CADRE_TEST_BINARY=$(pwd)/crates/target/debug/cadre.exe pnpm --filter @cadre/client test
```

Leave it unset when your change touches `crates/`, because then the rebuild is the point.

One name trap left: `@cadre/api` (now `services/api`) is Go, not TypeScript.
