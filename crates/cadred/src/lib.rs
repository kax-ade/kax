//! The composition root — `packages/cli/src/host.ts` + `packages/cli/src/daemon.ts`, and the
//! daemon half of `cadre up`.
//!
//! Every other crate in this workspace answers a question in isolation. This one is the only place
//! that has to make them agree, which is why it is also the only place two kinds of defect can
//! appear at all: a **seam mismatch** (two crates modelling the same contract differently) and a
//! **whole-process cost** (a footprint, a thread count, a port). Both are recorded here rather than
//! in the crate that half-caused them.
//!
//! # What is wired
//!
//! | this crate | the TypeScript it ports |
//! |---|---|
//! | [`adapters::create_adapter_registry`] | `host.ts`'s `createAdapterRegistry` |
//! | [`host::DaemonHost`] | `daemon.ts`'s `controlHost` + `compositeHost` |
//! | [`daemon::start_daemon`] | `daemon.ts`'s `startDaemon` |
//! | [`mirror::start_discovery`] | `host.ts`'s `MirrorDiscovery` construction |
//! | [`paths`] | `pair.ts`'s `defaultConfigDir`, `daemon-control/paths.ts`, `host.ts`'s `readMirrorConfig` |
//! | [`lock`] | `daemon-control/lock.ts` |
//! | [`http`] | the ambient `fetch` `cadre-archive` refuses to link |
//! | [`transcripts`] | `host.ts`'s `locateTranscriptById` + `vendorTranscriptPath` |
//! | `main.rs`'s first two lines | `approval-hook.ts`'s inlined-JS program, deleted |
//!
//! # What is deliberately **not** here
//!
//! Named rather than stubbed, because a stub reads as done:
//!
//! - **The rest of the `cadre` CLI.** `ps`, `attach`, `spawn`, `run`, `login`, `share`, `invite`,
//!   `workspaces`, `daemon <verb>` are client-side commands that dial a daemon; none of them is the
//!   daemon. `cadre up`'s daemon half is the whole target.
//! - **`runtime.json`.** `daemon-control/engine.ts` exists to locate a *Node* interpreter to spawn
//!   `cadred` with, re-validating the last known good path so a version manager switching Node does
//!   not silently break autostart. A static binary is its own runtime: there is nothing to locate,
//!   nothing to re-validate and nothing to record. This is the first of the port's premises to pay
//!   out in deleted code rather than in a benchmark.
//! - **`FsManager` / `ShellManager`.** `fs.*` and `shell.*` have no Rust port yet
//!   (`cadre-daemon-support` ports liveness, mirror, projects and conversation, and says so), so
//!   `compositeHost`'s two other branches have nothing to route to. [`host::DaemonHost`] therefore
//!   routes VCS commands and nothing else, and an `fs.listDir` reaches the session manager, which
//!   does not answer it. That is the honest state: an unanswered command, not a fabricated reply.
//! - **The relay archive environment (`archiveDepsFor`).** `cadre-daemon` now takes a
//!   `Deps::archive`, and this crate leaves it `None` — which that crate documents as a *supported*
//!   configuration rather than a degraded one (grants release at epoch 0, nothing else changes).
//!   The reason is a missing dependency rather than a missing decision: `archiveDepsFor` builds an
//!   `ArchiveClient` from a **relay-authenticated** token, and the credential flow that mints one
//!   (`cadre login`) is among the CLI commands deliberately not ported here. What *is* wired is the
//!   piece that cannot be added later without risk: the session key store the manager and every
//!   uplink share (see below).
//! - **Shell-orphan reaping.** `startDaemon` kills the terminals a crashed daemon left behind,
//!   before the port opens. There is no `ShellManager` to ask, so there is nothing to call — which
//!   is a different thing from a call that was forgotten, and [`daemon::start_daemon`] says so at
//!   the line it would occupy. `live_session` reconciliation, which shares that position, **is**
//!   wired: `cadre-daemon` maintains the table now.
//!
//! # The seam mismatches this crate found
//!
//! These are the defects only a composition root can see. Each is answered where it is documented:
//!
//! 1. **Two `AgentAdapter` traits.** `cadre-adapter` defines one; `cadre-daemon` defines its own
//!    narrowing and deliberately does not depend on `cadre-adapter`. Nothing implements both, so
//!    the daemon could not have driven a real adapter before this crate.
//!    [`adapters::BridgedAdapter`] is that impl, and the conversion is lossy in three places it
//!    names.
//! 2. **`can_set_model` has no source.** `cadre-daemon::AgentSession` asks a session whether it can
//!    change model in place (the T0/T1 rebind fork); `cadre-adapter::AgentSession` expresses the
//!    same capability as a `set_model` that defaults to `Err`, which cannot be *asked*. See
//!    [`adapters::BridgedAdapter`].
//! 3. **The PTY channel narrows at the seam.** `cadre-adapter::PtyChannel` is a byte stream
//!    (`on_data`, `write`, `pause`, `resize`); `cadre-daemon::PtyChannel` is `cols`/`rows`/`pid`.
//!    [`adapters::BridgedAdapter`] bridges the second from the first, so a `pty` session's **pid**
//!    reaches the `live_session` row — which is what makes the foreign-PTY refusal survive a daemon
//!    restart — and its allocated size reaches the rebind pricing. What does **not** cross is the
//!    byte stream, and consequently `pty.attach`, `pty.input` and `pty.resize` are still
//!    unanswered: a `pty` session spawns, gates its tool calls, records its process and mirrors its
//!    transcript into the event log, and nobody can watch or type into the terminal.
//! 4. **No HTTP client existed.** `RelayForwarderOptions::http` is required and no crate here
//!    implements `HttpTransport` outside of tests. [`http`] is the production one, and its TLS gap
//!    is the same gap `cadre-relay-client`'s TLS-less `tokio-tungstenite` already had.
//! 5. **One `SessionKeyStore`, and nothing makes you share it.** `Deps::session_key_store` and
//!    `RelayForwarderOptions::session_key_store` are both required and both default-constructible,
//!    so wiring two different stores compiles and runs — and then the manager seals a chunk with one
//!    key while the uplink publishes a grant for another, which is the archive epoch invariant
//!    breaking with no error anywhere. `daemon.rs`'s `wire_session_keys` is the single source, and
//!    `the_manager_and_every_forwarder_share_one_session_key_store` is the fence; it was watched
//!    failing against a deliberately un-shared store.
//! 6. **Two identical `LivenessProbe` traits.** `cadre_daemon::LivenessProbe` and
//!    `cadre_daemon_support::liveness::LivenessProbe` declare the same three methods; only the
//!    composition root has both in scope. See `daemon.rs`'s `BridgedLiveness`.
//!
//! # Measured: the number the whole port was motivated by
//!
//! `src/bin/idle_footprint.rs`, release build, Windows 11 Pro 26200, 2026-08-15. The counter is
//! **`PROCESS_MEMORY_COUNTERS_EX.PrivateUsage`**, read from outside the process via
//! `GetProcessMemoryInfo` — **private committed bytes**, which is `Get-Process`'s
//! `PrivateMemorySize64` and Task Manager's "Commit size". It is deliberately *not* called "private
//! working set": that name means resident-and-private, has no field in
//! `PROCESS_MEMORY_COUNTERS_EX` at all, and would have to come from `QueryWorkingSetEx`. MB below
//! is 10⁶ bytes.
//!
//! | | |
//! | --- | --- |
//! | idle private committed bytes (`PrivateUsage`) | **4.8 – 5.2 MB**, flat over 45 s |
//! | working set (`WorkingSetSize`, includes shared pages) | 11.6 – 11.8 MB |
//! | corpus swept | 1,091 files / 3.43 GB (`~/.claude/projects`) + 877 files / 1.99 GB (`~/.codex/sessions`) |
//! | mirrors adopted | **111**, read back over the daemon's own `session.list`, equal before and after the sampling window |
//! | sessions spawned | 0 |
//! | clients attached during sampling | 0 |
//! | release binary on disk | 12.9 MB |
//! | threads | 38 (cross-checked with `Get-Process cadred`, whose `PrivateMemorySize64` read 4.61 MiB = 4.8 MB) |
//!
//! An earlier run of the same program, before durability (the SQLite conversation store, the
//! transcript vault, `live_session` reconciliation) was wired, read **4.4 – 4.6 MB** over a 10.3 MB
//! working set with an 11.0 MB binary. So the whole of §2.2's durable half costs roughly **+0.4 MB
//! resident and +1.9 MB on disk**, which is the one before/after this crate is in a position to
//! report.
//!
//! Read it as four separate claims, because they are:
//!
//! 1. **This is the whole daemon**, not a subsystem: the adapter registry with its `PATH` probes
//!    warmed, the session manager, the project manager, the transport server bound and answering,
//!    and mirror discovery **on** against the real corpus. What is *not* running is named above the
//!    table — no relay uplink (none is configured), no `fs`/`shell` managers (not ported), and no
//!    archiver (`Deps::archive` is `None`, for the reason given above). Durability *is* wired: the
//!    conversation store, the transcript vault and `live_session` reconciliation all ran. The
//!    forwarder and WebRTC stacks are **linked into the binary** and contribute to the 11.0 MB on
//!    disk, but no uplink task exists in these samples.
//! 2. **Against `2026-08-06-rust-engine-port-evaluation.md` §3.4's ~129–135 MB for Node `cadred`**
//!    (post-eager-indexing-fix, which `bb1a50a` shipped) this is ~1/28th — but that is a *loose*
//!    comparison and saying so is part of reporting it. The Node figure is **quoted, not re-measured
//!    today** (the TypeScript is not built in this worktree), it was taken with a counter this file
//!    cannot confirm was `PrivateUsage`, and a Node daemon's process tree is not necessarily one
//!    process. The claim that survives all of that is the order of magnitude, not the ratio's third
//!    digit.
//! 3. **The evaluation's estimate was 15–40 MB at "low-medium confidence, not measured for this
//!    workload".** The measurement comes in *below* the low end, by 3–9×. The estimate was not
//!    wrong so much as sized for a daemon carrying subsystems this one does not yet carry; the
//!    honest reading is "the port's footprint premise holds with room to spare, on a daemon that is
//!    not yet feature-complete".
//! 4. **It is not a claim about mirror discovery's cost.** `cadre-daemon-support` measured that
//!    separately at +1.1 MB and said plainly that it is *the algorithm, not the language* — design
//!    D1's deferred tailer, which the TypeScript also has now. Nothing here re-litigates that. What
//!    this adds is the part only a composition root could supply: the ~6 MB *floor* under it, which
//!    in Node is a V8 heap and here is a tokio runtime.

#![forbid(unsafe_code)]

pub mod adapters;
pub mod daemon;
pub mod host;
pub mod http;
pub mod lock;
pub mod mirror;
pub mod paths;
pub mod transcripts;

pub use daemon::{start_daemon, DaemonHandle, DaemonOptions};

/// The product version, for `daemon.info`.
///
/// Read from the crate's own `version` (`0.0.0` for every crate in this workspace) rather than from
/// `packages/cli/src/version.ts`, and that difference is worth one line: the TypeScript reads its
/// `package.json` at build time, and a Rust daemon that lied about being `0.12.x` because a string
/// was copied would be worse than one that admits it is a pre-release port.
pub const CADRE_VERSION: &str = env!("CARGO_PKG_VERSION");
