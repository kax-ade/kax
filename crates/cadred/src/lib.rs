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
//! | [`fs`] | `host.ts`'s `FsManager` + `FsAuthorizer` construction, and `@cadre/transport`'s `ReplyContext` as `cadre-fs` needs it |
//! | [`shell`] | `host.ts`'s `ShellManager` construction, and the `PtyBridge` the shell byte path had no implementation of |
//! | [`paths`] | `pair.ts`'s `defaultConfigDir`, `daemon-control/paths.ts`, `host.ts`'s `readMirrorConfig` |
//! | [`lock`] | `daemon-control/lock.ts` |
//! | [`http`] | the ambient `fetch` `cadre-archive` refuses to link, now over TLS as well |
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
//! - **`fs.*`, `shell.*` and `project.*` over a *relay* binding.** They are answered on the local
//!   transport (see [`fs`] and [`shell`]) and the uplink still routes only session commands, because
//!   `cadre_forwarder::ManagerHost` holds a `SessionManager` and nothing else. `host.rs` names the
//!   one concrete thing that blocks the filesystem half — `ForwarderHost::handle` hands out a
//!   *borrowed* `&Caller` and `FsManager` needs an owned reply context, and `Caller`'s binary
//!   replier is unreachable through that borrow — so an `fs.readFile` routed there today would have
//!   to declare itself binary-less and refuse every read. `shell.*` needs no such fix: a relay
//!   caller is refused by the shell authorizer on locality whether or not it is routed.
//! - **The relay archive environment (`archiveDepsFor`).** `cadre-daemon` now takes a
//!   `Deps::archive`, and this crate leaves it `None` — which that crate documents as a *supported*
//!   configuration rather than a degraded one (grants release at epoch 0, nothing else changes).
//!   The reason is a missing dependency rather than a missing decision: `archiveDepsFor` builds an
//!   `ArchiveClient` from a **relay-authenticated** token, and the credential flow that mints one
//!   (`cadre login`) is among the CLI commands deliberately not ported here. What *is* wired is the
//!   piece that cannot be added later without risk: the session key store the manager and every
//!   uplink share (see below).
//! - **A raw byte path for shell output.** Terminal bytes reach a shell viewer as base64
//!   `shell.output`, never as binary frames, because `cadre_shell::bytes::ShellSink` exposes
//!   `send_binary` as a *defaulted method* rather than as the `Option` its `pty.*` counterpart is —
//!   so an implementation of `ShellBytes` cannot ask whether a subscriber accepts bytes, and
//!   guessing "yes" would deliver silence to every text-only client. [`shell`] states it, tests the
//!   safe choice, and names the one-method fix that belongs in `cadre-shell`. The agent `pty.*`
//!   path is unaffected and keeps its byte path.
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
//!    implements `HttpTransport` outside of tests. [`http`] is the production one. It now speaks
//!    `https://` over `cadre_transport::tls` — resolving that crate's trust policy **once** rather
//!    than per request, and gaining the proxy refusal the WebSocket side already had — so the relay
//!    uplink can reach a production relay rather than only a local fixture. What is refused is
//!    unchanged in kind and larger in number: a non-`http(s)` scheme, a configured proxy, a trust
//!    configuration with no anchors, and a certificate this process will not accept. None of them
//!    has a path back to plaintext.
//! 7. **`ShellBytes` had no implementation, and `PtyBridge` was the implementation.** The shell
//!    crate names the byte path as a trait rather than porting `pty/bridge.ts`, precisely so the
//!    coalescing window, the backpressure policy and the ring's age bound are not forked; the daemon
//!    crate has the one implementation. Only this crate has both, so [`shell::ShellBridge`] is the
//!    join. It used to *translate* as well as join — `pty.output` into `shell.output`, and the
//!    session id off a `shell.`-typed binary frame — because the bridge was modelled as
//!    agent-shaped; that half was pushed down into `cadre_daemon::pty::PtyTarget`, the kinded target
//!    the TypeScript original always carried, and both rewrite functions were deleted. What is left
//!    here is shape adaptation only, and it is the smaller and duller thing a join should be.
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
//! Re-measured 2026-08-16, with `fs.*`, `shell.*` and TLS wired. **Three runs**, because the
//! previous entry recorded a band and one run cannot say whether a band moved:
//!
//! | | 2026-08-15 (before) | run 1 | run 2 | run 3 |
//! | --- | --- | --- | --- | --- |
//! | idle private committed bytes (`PrivateUsage`) | **4.8 – 5.2 MB** | 4.9 – 5.4 MB | 4.8 – 5.1 MB | 4.9 – 5.3 MB |
//! | working set (`WorkingSetSize`, includes shared pages) | 11.6 – 11.8 MB | 12.7 – 12.9 MB | 12.2 – 12.3 MB | 12.2 – 12.3 MB |
//! | corpus swept | 1,091 files / 3.43 GB + 877 / 1.99 GB | 1,099 / 3.45 GB + 884 / 2.00 GB | same | same |
//! | mirrors adopted (`session.list`, equal before and after the window) | **111** | **116** | **116** | **117** |
//! | sessions spawned / clients attached | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
//! | release binary on disk | 12.9 MB | **15.3 MB** | 15.3 MB | 15.3 MB |
//!
//! **So the three additions cost nothing measurable at idle and +2.4 MB on disk.** Both halves of
//! that need saying precisely:
//!
//! - The idle bands overlap and the run-to-run spread (±0.3 MB across three runs) is wider than the
//!   difference between them, so the honest statement is *no detectable change*, not "+0.1 MB". The
//!   corpus also grew by five or six mirrors between the two dates, which pushes the same way and is
//!   not separated here.
//! - That it is ~zero is a *consequence of a decision*, not luck. An `FsManager` with no roots
//!   consulted and a `ShellManager` with no terminals are a few `Arc`s; the ring, the coalescer and
//!   the process registry cost nothing until a terminal exists. And the trust store is read **lazily
//!   on the first `https://` request** rather than at construction ([`http`]) — resolving eagerly
//!   would have put ~150 platform anchors into every daemon's heap, including every daemon that
//!   never makes an HTTPS request, and would have shown up here.
//! - **+2.4 MB on disk** is the number that is real and not noise: `rustls` + `ring` +
//!   `rustls-native-certs` + `webpki-roots` + `tokio-rustls`, plus `cadre-fs` and `cadre-shell`.
//!   `cadre-transport`'s own measurement predicted +1.38 MiB for the TLS half alone on a binary that
//!   dials, which is consistent with the rest being the two feature crates.
//!
//! Read it as four separate claims, because they are:
//!
//! 1. **This is the whole daemon**, not a subsystem: the adapter registry with its `PATH` probes
//!    warmed, the session manager, the project manager, the filesystem and shell managers, the
//!    transport server bound and answering, and mirror discovery **on** against the real corpus.
//!    What is *not* running is named above the table — no relay uplink (none is configured) and no
//!    archiver (`Deps::archive` is `None`, for the reason given above) — and what is wired but idle
//!    is `fs`/`shell`: no root was consulted and no terminal was opened during the window, which is
//!    the ordinary state of a daemon nobody is browsing files on. Durability *is* wired: the
//!    conversation store, the transcript vault and `live_session` reconciliation all ran. The
//!    forwarder, TLS and WebRTC stacks are **linked into the binary** and contribute to the 15.3 MB
//!    on disk, but no uplink task exists in these samples.
//! 2. **Against `2026-08-06-rust-engine-port-evaluation.md` §3.4's ~129–135 MB for Node `cadred`**
//!    (post-eager-indexing-fix, which `bb1a50a` shipped) this is ~1/28th — but that is a *loose*
//!    comparison and saying so is part of reporting it. The Node figure is **quoted, not re-measured
//!    today** (the TypeScript is not built in this worktree), it was taken with a counter this file
//!    cannot confirm was `PrivateUsage`, and a Node daemon's process tree is not necessarily one
//!    process. The claim that survives all of that is the order of magnitude, not the ratio's third
//!    digit.
//! 3. **The evaluation's estimate was 15–40 MB at "low-medium confidence, not measured for this
//!    workload".** The measurement comes in *below* the low end, by 3–9×. The estimate was not
//!    wrong so much as sized for a daemon carrying subsystems this one does not yet carry — and two
//!    of the three it was missing (`fs.*`, `shell.*`) have now been added at no measurable idle
//!    cost, which is a small piece of evidence that the gap is not simply "features not written yet".
//!    The honest reading is still "the port's footprint premise holds with room to spare, on a
//!    daemon that is not yet feature-complete".
//! 4. **It is not a claim about mirror discovery's cost.** `cadre-daemon-support` measured that
//!    separately at +1.1 MB and said plainly that it is *the algorithm, not the language* — design
//!    D1's deferred tailer, which the TypeScript also has now. Nothing here re-litigates that. What
//!    this adds is the part only a composition root could supply: the ~6 MB *floor* under it, which
//!    in Node is a V8 heap and here is a tokio runtime.

#![forbid(unsafe_code)]

pub mod account_backups;
pub mod adapters;
pub mod agent_skills;
pub mod agent_tools;
pub mod asset_studio;
pub mod attribution;
pub mod bindings;
pub mod boot;
#[cfg(any(unix, windows))]
pub mod build_execution;
pub mod build_runs;
pub mod codex_daemon;
pub mod computer_use;
pub mod coordinator;
pub mod daemon;
pub mod discovery;
pub mod environment;
pub mod executables;
pub mod folder_vet;
pub mod forges;
pub mod fs;
pub mod game_export;
mod game_inspect;
mod gear_zero_allowance;
mod gear_zero_api;
pub mod gear_zero_assets;
mod gear_zero_input;
mod gear_zero_operations;
pub mod gear_zero_sync;
mod gear_zero_wallet;
pub mod git_view;
pub mod godot_discovery;
pub mod godot_play;
pub mod harden;
pub mod history;
pub mod host;
pub mod http;
pub mod lock;
pub mod machine_name;
pub mod mirror;
#[cfg(test)]
mod mirror_measure;
pub mod models;
pub mod move_films;
pub mod native_open;
pub mod node_runtime;
pub mod paths;
pub mod peer;
pub mod plugins;
pub mod portable_history;
mod power;
mod process_versions;
pub mod projects;
pub mod prompt_enhance;
pub mod provider_account_controls;
pub mod provider_accounts;
pub mod provider_cli;
pub mod provider_gate;
pub mod provider_probe;
pub mod provider_settings;
pub mod providers;
#[cfg(test)]
mod relay_forwarding;
pub mod rewind_files;
mod round_history;
pub mod search;
pub mod session_commits;
pub mod shell;
pub mod task_output;
mod timestamps;
pub mod transcripts;
pub mod tripo;
pub mod unreal_farm;
pub mod vcs_status;
#[cfg(any(target_os = "macos", windows))]
pub mod web_preview;

pub use daemon::{
    origin_policy_from_env, start_daemon, DaemonHandle, DaemonLogHook, DaemonOptions,
};

/// The product version, for `daemon.info` and `cadre --version`.
///
/// Read from the crate's own `version`, which every crate here inherits from `[workspace.package]`
/// in `crates/Cargo.toml`. That pin used to be `0.0.0` — deliberately, while `packages/cli` held
/// the version the shipped CLI reported. Deleting that package left this the number a user sees,
/// and `0.0.0` made every bug report name the same non-build (#179), so the workspace now carries
/// the product version and a drift guard in `packages/client/src-tauri/src/paths.rs` holds it
/// equal to the installer's and the About box's.
pub const CADRE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The abbreviated git sha `build.rs` found, or `""` when it could not ask. See {@link build_stamp}.
pub const CADRE_BUILD_COMMIT: &str = env!("CADRE_BUILD_COMMIT");

/// That commit's own date, RFC 3339, or `""`. See {@link build_stamp}.
pub const CADRE_BUILD_COMMITTED_AT: &str = env!("CADRE_BUILD_COMMITTED_AT");

/// Which git paths `build.rs` asked cargo to re-run it for, comma-separated. Empty outside a
/// checkout. See `crates/cadred/build.rs` for what each name covers.
///
/// The stamp above is only worth anything if it is **fresh**, and freshness is entirely a property
/// of those `rerun-if-changed` watches: drop them and the build script keeps emitting a stamp, just
/// an ever-older one — whose only symptom is a false "your engine is stale" against a daemon that
/// is perfectly current. That is a regression nothing would notice for weeks, so the set is
/// exported to make it assertable.
///
/// **Names, not a count**, and that is the review's doing: a count of two was satisfied by a watch
/// set with a real hole in it (a branch living only in `packed-refs` has no loose ref to watch, and
/// the commit that creates one touches nothing else being watched).
pub const CADRE_BUILD_WATCHED: &str = env!("CADRE_BUILD_WATCHED");

/// The source revision this binary was built from, for `daemon.info.result.build` (#451).
///
/// **This is the only thing a daemon reports that differs between two builds.** `CADRE_VERSION`
/// and the protocol version are both a static `0.1.0` that has never been bumped, so before this
/// existed there was no way for anyone — a client, a CLI, a bug report — to tell a daemon built
/// three weeks ago from one built a minute ago. `crates/cadred/build.rs` explains why the identity
/// is a commit rather than a build timestamp.
///
/// `None` when the binary was built outside a git checkout. That is a real case (a source tarball,
/// a vendored release) and not an error: the field is optional on the wire and every reader treats
/// absence as "this daemon does not say" rather than as a fault. It is emphatically *not* a licence
/// to substitute a placeholder — a reader comparing against `"unknown"` would draw a conclusion
/// from a value that means the opposite.
#[must_use]
pub fn build_stamp() -> Option<cadre_protocol::generated::DaemonBuild> {
    parse_build_stamp(CADRE_BUILD_COMMIT, CADRE_BUILD_COMMITTED_AT)
}

/// The pure half of {@link build_stamp}, so the "git said nothing" branch is testable without one.
///
/// Both halves are required, not merely non-empty by convention: a sha with no date cannot be
/// *ordered* against another build, and ordering is the entire question a reader asks. Half a stamp
/// is therefore no stamp.
#[must_use]
pub fn parse_build_stamp(
    commit: &str,
    committed_at: &str,
) -> Option<cadre_protocol::generated::DaemonBuild> {
    if commit.is_empty() || committed_at.is_empty() {
        return None;
    }
    Some(cadre_protocol::generated::DaemonBuild {
        commit: commit.to_string(),
        committed_at: committed_at.to_string(),
    })
}

#[cfg(test)]
mod build_stamp_tests {
    use super::{build_stamp, parse_build_stamp};

    #[test]
    fn a_missing_half_is_no_stamp_at_all() {
        assert!(parse_build_stamp("", "2026-08-25T09:31:02+08:00").is_none());
        assert!(parse_build_stamp("14a58b1", "").is_none());
        assert!(parse_build_stamp("", "").is_none());
    }

    #[test]
    fn both_halves_are_carried_verbatim() {
        let stamp = parse_build_stamp("14a58b1", "2026-08-25T09:31:02+08:00").expect("a stamp");
        assert_eq!(stamp.commit, "14a58b1");
        assert_eq!(stamp.committed_at, "2026-08-25T09:31:02+08:00");
    }

    /// The stamp this binary actually carries, checked for *shape* rather than for a literal —
    /// the value is a different sha on every commit and pinning one would fail on the next.
    ///
    /// This is the test that fails if `build.rs` stops being run, stops finding git, or starts
    /// emitting something a client cannot order (see `engineBuildSkew`, which parses the date).
    #[test]
    fn this_binary_carries_a_usable_stamp() {
        let stamp = build_stamp().expect(
            "no build stamp: build.rs could not ask git for a revision. A build outside a checkout \
             is a legitimate case the protocol allows, but not one this workspace's own test run \
             should ever be in.",
        );
        assert!(
            stamp.commit.len() >= 7,
            "an abbreviated sha, got {:?}",
            stamp.commit
        );
        assert!(
            stamp.commit.chars().all(|c| c.is_ascii_hexdigit()),
            "{:?}",
            stamp.commit
        );
        assert!(
            cadre_daemon_support::timestamps::parse_rfc3339(&stamp.committed_at).is_some(),
            "committedAt must be orderable: {:?}",
            stamp.committed_at
        );
    }

    /// A stamp that is never refreshed is worse than no stamp: it under-reports the revision, so a
    /// **current** engine starts being reported as stale. That failure is silent and slow — it only
    /// appears after somebody commits without touching this crate — so the watches are asserted
    /// here instead of waited for.
    ///
    /// **By name, not by count**, because a count is satisfiable by the wrong set. The review that
    /// found the packed-refs hole found it against a passing count of two: a branch living only in
    /// `packed-refs` has no loose ref file to watch, and the commit that creates one modifies
    /// neither `HEAD` nor `packed-refs`. `refs-dir` is what closes that, so `refs-dir` is what this
    /// asserts.
    ///
    /// What it still cannot prove is that a commit *actually* re-stamps the binary — that needs a
    /// commit and a rebuild, which is not a unit test. Verified by hand instead, once: an empty
    /// `git commit`, touching no file in this package at all, moved the stamp from `479e660a` to
    /// `a5f323c8` on the next `cargo build -p cadred`, and resetting it moved the stamp back.
    #[test]
    fn the_stamp_is_watched_so_it_cannot_go_quietly_stale() {
        let watched: Vec<&str> = super::CADRE_BUILD_WATCHED.split(',').collect();
        for required in ["head", "refs-dir"] {
            assert!(
                watched.contains(&required),
                "build.rs did not watch `{required}`; it watched {watched:?}. Without it, a commit \
                 can leave the stamp reporting an older revision than this binary really has — \
                 which makes a *current* engine look stale, the one false positive that matters."
            );
        }
    }
}

mod blender_tools;
#[cfg(target_os = "macos")]
mod font_subset;
pub mod scene_assets;
#[cfg(any(target_os = "macos", windows))]
mod touch_controls;

mod toolbox_custody;
