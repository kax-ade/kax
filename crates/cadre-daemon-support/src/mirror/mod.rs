//! Discovery of human-started transcripts — `packages/daemon/src/mirror-discovery.ts`.
//!
//! Walks each vendor source's roots, registers every *fresh* transcript into the manager as a
//! summary, and keeps that summary's status honest as the file grows and goes quiet. Whether a
//! discovered conversation is readable-only is **not** decided here: it follows from the
//! session's derived state, which discovery neither knows nor asserts.
//!
//! # The algorithm, as ported
//!
//! Unchanged from the TypeScript, in the order it runs:
//!
//! 1. **`scan_once`** — for every source, for every root, walk the tree for `*.jsonl`
//!    ([`walk::find_jsonl`]), `stat` each, then `visit` them **newest first**. Guarded against
//!    re-entry, because it is invoked un-awaited from both the interval and the watcher flush.
//!    `start` runs the same pass with a budget on how many *new* transcripts it adopts, and
//!    hydrates the remainder behind the daemon's boot.
//! 2. **`scan_paths`** — the same `visit`, over exactly the paths a watcher reported, with no
//!    sweep. A full sweep costs ~74 ms over 1,245 files and a live agent writes continuously, so
//!    sweeping per wakeup would burn several percent of a core.
//! 3. **`visit`** — `stat`; for a tracked path, advance `modifiedAt` monotonically and, on
//!    *growth*, either re-list it or flip it back to running; for an untracked one, adopt it —
//!    unconditionally, unless somebody configured a freshness window.
//! 4. **`adopt`** — `locate()` (a bounded 64 KiB read in the adapter), then register a **summary
//!    only**: the tail adapter is handed over as a factory the manager runs on the first
//!    `session.attach`. A machine with hundreds of fresh transcripts therefore costs a `readdir`
//!    + `stat` + one bounded read per candidate and nothing more.
//! 5. **`make_room`** — nothing, by default. The listed set *can* be capped globally across sources
//!    ([`MirrorTuning::max_listed_mirrors`]), in which case the least-recently-active listed mirror
//!    is evicted and a candidate that is itself the least recently active stays
//!    tracked-but-unlisted rather than displacing something newer. No cap ships.
//! 6. **`derive_titles`** — the one pass that reads a transcript's *body*. Issue #436: a discovered
//!    conversation was named after its folder, which was invisible while adoption was capped at a
//!    day of history and became the whole list once it was not. It runs behind adoption, never in
//!    front of it, and never on the boot path at all — see [`MirrorDiscovery::adopt_recent`].
//! 7. **`check_idle`** — a mirror flips to `ended` once nobody is working on it. A live process
//!    holding it keeps it `running` however quiet it is (#998 §4); otherwise growth is the
//!    signal: no growth for `idleMs` ends it. But `lastActivityMs` only starts counting at
//!    adoption, so a daemon that has *never* seen a given file grow would call every transcript it
//!    just adopted active for a full idle window, however long it had really been sitting there —
//!    so until the first observed growth the transcript's own mtime is used instead, and after it
//!    the mtime is not consulted at all. Deliberately does **not** stop the tailer, so a file that
//!    grows again flips back seamlessly.
//!
//! # What the briefing said, and what is actually true
//!
//! The task this port was given described `MirrorDiscovery.start()` as installing "a `chokidar`
//! watch at `depth: 4`", costing "425–460 MB of RSS". **That describes the code as it was when
//! `2026-08-06-rust-engine-port-evaluation.md` §3.4 measured it, not the code being ported.** The
//! companion design (`2026-08-06-mirror-indexing-footprint-design.md`) has since been
//! implemented in TypeScript, and this port follows the *current* file:
//!
//! | design item | status in the TypeScript being ported |
//! | --- | --- |
//! | D1 deferred adoption (register the summary, not the tailer) | **done** — `registerDeferredMirror`, and `adopt` no longer calls `adapter.start()` |
//! | D5 native recursive watch, `rescanMs` split from `pollMs` | **done** — `fs.watch(root, {recursive:true})`, `rescanMs` defaults to 15 s |
//! | D6 `maxListedMirrors`, LRU, global across sources | **done** — `makeRoom` |
//! | D2/D3/D4 (bounded backfill, flat lines, byte-capped ring) | **in `@cadre/adapter` and `session.ts`**, outside this file |
//! | §3.4 "nothing is ever released" | **partly open** — see below |
//!
//! So the 425–460 MB is not a number this code can still produce: the allocation was
//! `adapter.start()` reading whole transcripts at offset 0, and it is no longer called at
//! discovery time. What *is* still open from §3.4 is the [`Tracked`] table and `claimed_paths`:
//! neither has a delete, so both grow monotonically with the number of distinct transcript paths
//! a daemon has ever seen. `make_room` un-*lists* an entry but deliberately keeps it tracked, so
//! the next sweep does not re-adopt it and thrash the roster. At ~200 bytes an entry that is
//! ~250 KB for the 1,245-file corpus — real, bounded by the filesystem rather than by uptime, and
//! two orders of magnitude below what the design was about.
//!
//! # Room left for the rest of the design
//!
//! Deliberate seams, each so that the remaining work is a change of strategy and not a rewrite:
//!
//! * **[`MirrorTuning`] is exactly the `~/.cadre/config.json` shape D7 proposes** (`freshness`,
//!   `idle`, `poll`, `rescan`, `backfill_bytes`, `max_listed_mirrors`). Wiring the config file up
//!   is a `serde` derive on that struct.
//! * **[`walk::find_jsonl`] streams** rather than returning a `Vec<PathBuf>`, so a walk that
//!   filters by directory mtime, caps its own work, or yields between subtrees is a change inside
//!   `walk.rs`.
//! * **The tracked table is one struct with methods** ([`Tracked`] behind [`State`]), so §3.4's
//!   eviction is a policy added there rather than pointer surgery across `visit`/`adopt`/`relist`.
//! * **The watcher is [`watch::RootWatcher`]**, so the fallback-rescan decision and the
//!   event→path translation are one file, and the platform divergence is documented where it
//!   lives.
//! * **The manager is a trait** ([`MirrorManager`]), so D6's "the caps live on `SessionManager`"
//!   stays true: this crate has the *listed* cap because the TypeScript does, and the *live
//!   tailer* cap (`maxLiveMirrors`) is on the other side of the seam, where it belongs.
//!
//! What is **not** here, deliberately: a different walk, a different freshness rule, or an
//! eviction the TypeScript does not have. A behaviour change hidden inside a port is the worst
//! outcome available.
//!
//! # Measured, on this machine
//!
//! Against the real vendor roots — **1,373 files / 3.78 GB** under `~/.claude/projects` and
//! **1,134 files / 2.06 GB** under `~/.codex/sessions` (2,507 files, 5.84 GB), Windows 11 Pro
//! 26200, 2026-08-26.
//!
//! ## What removing the bounds costs
//!
//! A real `cadre up` against those roots, same binary both columns, the left one with
//! `{"mirror":{"freshnessHours":24,"maxListedMirrors":200}}` in `config.json` to reinstate the old
//! behaviour:
//!
//! | | old bounds | no bounds |
//! | --- | --- | --- |
//! | conversations listed | **75** | **573** |
//! | daemon answers `session.list` | 295 ms | 293 ms |
//! | first conversation on the roster | 554 ms | 551 ms |
//! | roster complete | 554 ms | 1.9 s warm / ~25 s cold, **off the boot path** |
//! | daemon RSS | 23.2 MB | 26.5 MB |
//!
//! So the price of seven and a half times the conversations is **+3.3 MB of RSS** — about 7 KB per
//! conversation, which is the summary, the tracked entry and the deferred factory — and a hydrate
//! that runs behind the daemon rather than in front of it. Time to a usable daemon did not move.
//!
//! The cold/warm spread is the OS file cache, not the algorithm: a `locate` is a seek and a read,
//! and the first pass of the day pays for 2,507 of them. It is also why
//! [`crate::mirror::MirrorTuning::initial_adopt`] exists — without it that cold pass was **28
//! seconds of blocked boot**.
//!
//! ## What adding titles costs (issue #436)
//!
//! Same rig, same roots, warm, three interleaved runs of each binary — the left column is `main` at
//! 23841c8b and the right is with [`MirrorDiscovery::derive_titles`]:
//!
//! | | no titles | with titles |
//! | --- | --- | --- |
//! | daemon answers `session.list` | 75 / 78 / 75 ms | **76 / 82 / 75 ms** |
//! | first conversation on the roster | 155 / 162 / 163 ms | **158 / 164 / 155 ms** |
//! | roster complete (575 conversations) | 588 / 605 / 605 ms | 588–605 ms, unchanged |
//! | first *titled* conversation | — | 602 / 609 / 571 ms |
//! | everything settled, titles included | 588 / 605 / 605 ms | 853 / 887 / 816 ms |
//! | conversations carrying a title | 0 | **567 of 575 (98.6%)** |
//!
//! Boot did not move, which is the whole point of the pass being separate: `adopt_recent` is what
//! `start` awaits and it reads no transcript bodies at all. What the titles cost is ~250 ms of
//! background work *after* the roster is already complete, and every conversation on it is titled
//! within a second of the daemon coming up.
//!
//! The eight without one are Codex rollouts whose first human turn is past the read budget or which
//! have none; **no Claude conversation on this machine falls back to the folder**.
//!
//! ## What remembering `locate` buys (`crate::mirror_entry`)
//!
//! Same rig, two consecutive real `cadre up` runs over the same state directory, 2026-08-30. The
//! left column is the first boot after the table was introduced, so nothing is remembered yet; the
//! right is the very next boot.
//!
//! | | cold (nothing remembered) | warm |
//! | --- | --- | --- |
//! | awaited boot sweep | 1,233 ms, adopted 64, **deferred 2,386** | **134 ms, adopted 4, deferred 0** |
//! | the hydrate sweep behind it | **51,718 ms** for the other 2,387 | not needed |
//! | `derive_titles` | n=191 | **n=7** |
//! | rows written | 2,425 | — |
//!
//! Of those 2,425 remembered answers, **1,940 are refusals** — subagent transcripts and
//! non-interactive rollouts — against 485 locations. That ratio is the argument for storing a
//! refusal at all: four fifths of the reads this removes were files that were never going to be
//! adopted, re-opened and re-refused on every boot since the daemon existed.
//!
//! `deferred 0` is the part that shows on screen. `initial_adopt` rations *reads*, so once an answer
//! is remembered it is not charged for — and the awaited pass therefore lists the whole roster
//! rather than the newest 64 of it, with `mirror_title` naming every row as it arrives.
//!
//! The four adoptions and seven titles on the warm boot are not cache misses in the interesting
//! sense: they are transcripts that genuinely changed between the two runs, which on a machine with
//! live agents on it is the expected floor rather than an error term.
//!
//! ## The sweep itself
//!
//! `examples/mirror_footprint.rs`, release build (its locator is a simplified first-line read, so it
//! adopts more files than the real one and is a measure of the *walk*, not of the roster):
//!
//! | | cold | warm | warm |
//! | --- | --- | --- | --- |
//! | sweep | 28,164 ms | 180.7 ms | 178.3 ms |
//! | mirrors adopted | 1,955 | 1,955 | 1,955 |
//! | RSS above pre-scan baseline (6.4 MB) | +3.8 MB | +3.6 MB | +3.7 MB |
//!
//! Two claims worth keeping separate:
//!
//! 1. **+3.8 MB for 1,955 adopted mirrors, flat across passes.** The 417–425 MB §3.4 attributed to
//!    this feature is *not* a number this code can produce in either language, because the
//!    allocation was `adapter.start()` and it is no longer called. Adoption is a summary and a
//!    factory; the transcript is not read until somebody attaches.
//! 2. **~180 ms warm per sweep** over 2,507 files — 72 µs/file, against the TypeScript's measured
//!    59 µs over a corpus half the size. At the 15 s `rescanMs` that is 1.2% of one core.
//!
//! And one thing this does not measure: it is `scan_once` + `locate` against a recording manager,
//! not a daemon. The whole-process numbers are the table above it.

mod walk;
mod watch;

#[cfg(test)]
mod measure;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cadre_protocol::generated::Vendor;

use watch::{IndexWatcher, RootWatcher, Wakeup};

/// Flip a mirror to `ended` after this much idle time.
pub const DEFAULT_IDLE: Duration = Duration::from_secs(60 * 5);
/// Tail poll interval handed to the tail adapter.
pub const DEFAULT_POLL: Duration = Duration::from_millis(250);
/// Full `readdir`+`stat` sweep interval. The watchers provide liveness; this is the safety net,
/// so it is slow on purpose: 1,245 files cost ~74 ms, which at 250 ms was ~30% of a core.
pub const DEFAULT_RESCAN: Duration = Duration::from_secs(15);
/// Used instead when a root's recursive watch is unavailable (see [`MirrorDiscovery::start`]).
pub const FALLBACK_RESCAN: Duration = Duration::from_secs(2);
/// Debounce for watcher wakeups: an agent writing a transcript fires many events.
pub const WATCH_DEBOUNCE: Duration = Duration::from_millis(200);
/// Consecutive sweeps that must find a tailer frozen beside a growing file before it is rebuilt.
///
/// Two, so the alarm spans a full sweep interval either side of a single observation. One would
/// fire on a tailer that happened to be mid-read of a large append when the sweep stat'ed the file;
/// three would leave a genuinely stalled mirror silent for the better part of a minute, and the
/// whole complaint is that it was silent indefinitely.
pub const STALL_STRIKES: u8 = 2;
/// Transcripts [`MirrorDiscovery::start`] adopts before returning, newest first.
///
/// **Not a bound on what is reachable.** The rest is hydrated by a task started immediately
/// afterwards and nothing is dropped; this is only the answer to "how long may `cadre up` take",
/// because everything the daemon does after `start()` — the relay uplinks — waits behind it.
///
/// Measured on this machine, cold: a `locate` costs tens of milliseconds, so the awaited slice is
/// roughly that times this number. 64 keeps it comfortably inside a second, against 8.7 s at 200.
///
/// The floor comes from the other side: the mirror-indexing design measured **39** conversations
/// open at once on the busiest machine it saw, so 64 is more than one of those and the slice is, in
/// practice, everything a person is about to look at. Everything else is history, and history can
/// arrive over the next few seconds.
pub const DEFAULT_INITIAL_ADOPT: usize = 64;

/// Where a transcript's session metadata was found. `@cadre/adapter`'s `MirrorLocation`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorLocation {
    pub vendor: Vendor,
    pub session_id: String,
    pub resume_id: String,
    pub cwd: String,
    /// The session this transcript is a subagent of, by the parent's *native* id. See the adapter's
    /// field of the same name; the daemon resolves it to a session id at registration.
    pub parent_session_id: Option<String>,
    /// The parent's tool call that started this child, when the vendor records one.
    pub parent_tool_call_id: Option<String>,
    pub subagent_path: Option<String>,
    /// What started it, from the transcript's own metadata. See the adapter's field of the same name
    /// and `SessionSummary.spawnSource`. Issue #977.
    pub spawn_source: Option<cadre_protocol::generated::SessionSpawnSource>,
    /// The raw vendor word behind [`Self::spawn_source`]; display only.
    pub spawn_source_detail: Option<String>,
}

/// A remembered `locate` result — see [`crate::mirror_entry`] for what it saves.
///
/// An enum rather than `Option<MirrorLocation>` because there are **three** answers and only two of
/// them are "I know": located, refused, and never read. Collapsing the first two would make a cached
/// refusal indistinguishable from a cache miss, which is exactly the case the table exists for — the
/// refusals outnumber the adoptions on a real corpus, and a miss costs the read they are meant to
/// avoid.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CachedLocate {
    /// This file was read before, and this is what it said.
    Located(MirrorLocation),
    /// This file was read before and `locate` refused it — a subagent transcript, or a rollout with
    /// no interactive turn. Not a failure; an answer.
    Refused,
}

/// Running or ended. The manager's `markStatus` also accepts `"error"`; discovery never sends it,
/// so the seam does not carry it — a variant no caller can produce is a variant no reader can
/// trust.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MirrorStatus {
    Running,
    Ended,
}

/// What the adapter needs to start tailing one transcript.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorStartOptions {
    pub cwd: String,
    pub transcript_path: PathBuf,
    pub poll: Duration,
    /// How far back from EOF a materialised tailer backfills. `None` is the tailer's own default.
    pub backfill_bytes: Option<u64>,
    /// Resume point after an eviction. `None` means "derive from `backfill_bytes`".
    pub start_offset: Option<u64>,
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Reads a transcript's session metadata. `locateClaude` / `locateCodex` in `@cadre/adapter`.
///
/// A bounded read: the implementations read at most 64 KiB and parse one line, which is why
/// eager `locate()` for every fresh candidate is affordable and eager `adapter.start()` was not.
#[async_trait::async_trait]
pub trait MirrorLocator: Send + Sync {
    async fn locate(&self, path: &Path) -> Option<MirrorLocation>;

    /// What to call this conversation, derived from its transcript — issue #436. `None` when nothing
    /// can be derived, which leaves the folder name standing.
    ///
    /// **Not bounded like [`Self::locate`], and therefore never called on the same path.** A `locate`
    /// stops at the first record carrying a `cwd`, which is a few hundred bytes; a title has to look
    /// at the file's *end* (Claude rewrites its `ai-title` as the conversation grows) or read far
    /// enough in to reach the first human turn (a median of 14 KiB on Claude, 49 KiB on Codex). Paying
    /// that for every candidate at boot is exactly the cost #435 removed, so
    /// [`MirrorDiscovery::derive_titles`] is a separate pass that runs behind the roster and never in
    /// front of it.
    ///
    /// Defaulted to `None` so a locator with no notion of a title — a test double, or a vendor whose
    /// files say nothing about what a conversation is — needs no boilerplate to say so.
    async fn title(&self, _path: &Path) -> Option<String> {
        None
    }

    /// Vendor titles stored outside the transcript, keyed by native session ID.
    async fn indexed_titles(&self) -> Option<Arc<HashMap<String, String>>> {
        None
    }

    /// Native session IDs that the vendor's app index marks as deleted / unavailable
    /// (e.g. Claude Desktop `transcriptUnavailable: true`), so discovery does not surface them as
    /// live (#998 §4).
    async fn unavailable_sessions(&self) -> Option<Arc<HashSet<String>>> {
        None
    }

    /// Hint from an [`IndexWatcher`] that an external index changed, so stamp-based caches re-read
    /// even if a rewrite kept the same `(mtime, len)` within one filesystem timestamp tick.
    async fn invalidate_index_cache(&self) {}
}

/// One filesystem watch target for an external app-title index (#998 §4).
pub struct IndexWatch {
    pub root: PathBuf,
    pub recursive: bool,
    pub matches: Arc<dyn Fn(&Path) -> bool + Send + Sync>,
}

/// Builds the tailer for one transcript. **Never called by discovery** — it is handed to the
/// manager, which runs it on the first `session.attach` (design D1).
///
/// `Tail` is the adapter's session handle and is opaque here: `@cadre/adapter`'s `AgentSession`
/// is not part of this crate, and inventing a shape for it would fork that contract.
pub type MirrorTailFactory<Tail> =
    Arc<dyn Fn(Option<u64>) -> BoxFuture<'static, Result<Tail, String>> + Send + Sync>;

/// Starts a tail session. The adapter half of a [`MirrorSource`].
#[async_trait::async_trait]
pub trait MirrorAdapter<Tail>: Send + Sync {
    async fn start(&self, options: MirrorStartOptions) -> Result<Tail, String>;
}

/// A per-vendor scan target: which roots to walk, how to locate a transcript's session metadata,
/// and which tail adapter mirrors it.
///
/// **Source roots must be DISJOINT**: `tracked`/`claimed_paths` are keyed by file path, so a path
/// must belong to exactly one source. Overlapping roots would let the first matching source claim
/// a path under the wrong locator and adapter.
pub struct MirrorSource<Tail> {
    pub vendor: Vendor,
    pub roots: Vec<PathBuf>,
    pub index_watches: Vec<IndexWatch>,
    pub locate: Arc<dyn MirrorLocator>,
    pub adapter: Arc<dyn MirrorAdapter<Tail>>,
}

/// One deferred mirror registration — `SessionManager.registerDeferredMirror`'s parameter object.
pub struct DeferredMirror<Tail> {
    pub session_id: String,
    pub machine_id: String,
    pub vendor: Vendor,
    pub cwd: String,
    pub factory: MirrorTailFactory<Tail>,
    pub resume_id: Option<String>,
    pub binding_id: Option<String>,
    /// The transcript file's mtime, as an ISO-8601 instant.
    pub modified_at: String,
    /// Whether this conversation is still being written, **decided at registration** rather than
    /// left to the first [`MirrorDiscovery::check_idle`] sweep.
    ///
    /// It used to be neither carried nor asked: the manager hardcoded `running` for every
    /// discovered row and the sweep corrected it up to a `rescan` later. That is invisible on a
    /// warm daemon and glaring on a cold one — a boot adopts the whole corpus at once, so *every*
    /// conversation the machine has ever had was published as running and then walked back, and
    /// the roster a person sees in the first seconds after starting the engine is a page of green
    /// dots on conversations that finished days ago.
    ///
    /// The mtime already answers it. `ends_a_mirror_whose_transcript_was_last_written_before_the_idle_window`
    /// pins the same rule for the sweep; this carries it one step earlier, to the only moment that
    /// has no previous answer to fall back on.
    pub status: MirrorStatus,
    /// When the session really began, as an ISO-8601 instant, where the filesystem records the
    /// transcript's creation time. `None` leaves the manager to fall back — the daemon's own
    /// notion of "now" is the only other candidate, and it is the moment of *discovery*, which
    /// for anything a human started earlier is simply wrong.
    pub started_at: Option<String>,
    /// The session this transcript is a subagent of, by the parent's native id - see
    /// [`MirrorLocation::parent_session_id`]. The manager resolves and stamps it.
    pub parent_session_id: Option<String>,
    /// The parent's tool call that started it, when the vendor records one.
    pub parent_tool_call_id: Option<String>,
    pub subagent_path: Option<String>,
    /// What started it - see [`MirrorLocation::spawn_source`]. The manager decides from it whether
    /// the row is automated.
    pub spawn_source: Option<cadre_protocol::generated::SessionSpawnSource>,
    /// The raw vendor word behind `spawn_source`.
    pub spawn_source_detail: Option<String>,
}

/// The six methods `MirrorDiscovery` calls on `SessionManager`, and nothing else.
///
/// Cut this narrow on purpose. The TypeScript's `mirror-discovery.test.ts` constructs a real
/// `SessionManager` for every case, so a manager change reds discovery's suite and a discovery
/// failure has two possible authors. Here it cannot.
#[async_trait::async_trait]
pub trait MirrorManager<Tail>: Send + Sync {
    /// Whether the provider plugin permits transcript work right now.
    fn vendor_enabled(&self, _vendor: Vendor) -> bool {
        true
    }
    /// True if a transcript with this id should NOT be discovered: CADRE spawned the process
    /// writing it, or it was awakened/taken over in place. An **origin** question, not a state
    /// one — a session CADRE spawned and which has since died still owns its transcript path.
    fn is_claimed(&self, id: &str) -> bool;
    /// Record when a session's underlying transcript was last written. Monotonic on the manager's
    /// side, and throttled rather than broadcast per write: most advances ride messages the daemon
    /// already sends, and one that crosses into a new window is pushed so a live row keeps moving.
    fn mark_modified(&self, session_id: &str, modified_at: &str);
    fn mark_status(&self, session_id: &str, status: MirrorStatus);
    /// Whether a live process outside this daemon holds this conversation right now — the
    /// session's derived state reads `occupied`.
    ///
    /// Owner decision on #998 §4 (2026-10-26): a mirrored conversation is `running` **for as long
    /// as a live process holds it**, and only reads ended once nothing does. Growth alone used to
    /// decide, so a terminal left open and quiet for five minutes went grey while it was still
    /// open. [`MirrorDiscovery::check_idle`] asks this after the liveness refresh that precedes it.
    ///
    /// Synchronous, like the probe's own `occupant_of`: the answer is the probe's cached snapshot.
    /// **Defaulted to `false`**, which is "no signal" and keeps growth as the only witness — the
    /// behaviour before the decision, and the honest one for an embedder with no probe.
    fn is_occupied(&self, _session_id: &str) -> bool {
        false
    }
    /// Record what a conversation is about. **Never throttled, unlike [`Self::mark_modified`]**: a title
    /// arrives behind the roster, so a row that is not re-broadcast is a row that keeps its folder
    /// name on every screen until something else happens to it.
    ///
    /// `None` is "the derivation ran and there was nothing to find", which has to be reported for
    /// the same reason a title does: a client hiding rows until the daemon has decided will hide
    /// them for ever otherwise. It is the answer for a transcript with neither a vendor title nor a
    /// human turn inside the read budget.
    fn mark_title(&self, session_id: &str, title: Option<&str>);
    /// Remember this title across restarts, at the size it was derived from.
    ///
    /// Separate from [`Self::mark_title`] because that one is synchronous — it mutates the summary
    /// under the manager's state lock and broadcasts — and this awaits a database. Both are called
    /// for one derivation: the first puts the title on today's roster, the second puts it on the
    /// next boot's. See [`crate::mirror_title`].
    ///
    /// **Defaulted to remembering nothing**, which is the honest behaviour for an embedder with no
    /// store and keeps every in-memory test manager valid. The cost of not implementing it is a cold
    /// derive per boot, which is what happened before the table existed.
    ///
    /// `cwd` is stored beside the title so a later boot can ask whether the row is still in the
    /// publish scope *before* discovery has walked anything — issue #485. The caller has already
    /// checked the scope for **this** boot; the column is for the next one, and for a folder that gets
    /// unregistered in between.
    async fn remember_title(&self, _session_id: &str, _title: &str, _size: u64, _cwd: &str) {}
    /// The size a remembered title was derived at, or `None` if this session has none.
    ///
    /// Read once per entry to seed [`Tracked::titled_size`], which is what lets a restart inherit
    /// the memo instead of re-deriving every transcript on the machine.
    fn derived_size(&self, _session_id: &str) -> Option<u64> {
        None
    }
    /// What `locate` last said about this file, if it was read at exactly this `(size, mtime)`.
    ///
    /// **Synchronous**, unlike [`Self::remember_entry`] beside it, and for a reason worth stating:
    /// this is consulted inside [`MirrorDiscovery::sweep`] while deciding whether a candidate costs
    /// a read, so an `await` here would put the lookup back on the I/O path the cache exists to
    /// leave. Same split as [`Self::derived_size`] and [`Self::remember_title`].
    ///
    /// Freshness is the callee's to judge — see `MirrorEntrySet::fresh` — so a caller cannot read a
    /// stale row by forgetting to compare.
    ///
    /// **Defaulted to `None`**, meaning "never read", which is the honest answer for an embedder
    /// with no store and keeps every in-memory test manager valid. The cost of not implementing it
    /// is the cold walk that predates the table.
    fn cached_entry(
        &self,
        _path: &Path,
        _vendor: Vendor,
        _size: u64,
        _modified_ms: i64,
    ) -> Option<CachedLocate> {
        None
    }
    /// Remember what `locate` said about this file — `None` for a refusal, which is an answer and
    /// the more common one.
    ///
    /// **Defaulted to a no-op**, like [`Self::remember_title`].
    async fn remember_entry(
        &self,
        _path: &Path,
        _vendor: Vendor,
        _size: u64,
        _modified_ms: i64,
        _located: Option<&MirrorLocation>,
    ) {
    }
    /// Every path with a remembered answer, so a full sweep can name the ones whose file is gone.
    ///
    /// **Defaulted to empty**, which makes [`Self::forget_entries`] a no-op for an embedder with no
    /// store — correct, since there is nothing to retire.
    fn cached_paths(&self) -> Vec<String> {
        Vec::new()
    }
    /// Forget the remembered answers for files that are gone.
    ///
    /// Called only from a **full** sweep, which is the one pass authoritative about what exists —
    /// the same rule that governs retiring a mirror and pruning the in-memory refusal memo. A
    /// `scan_paths` visiting a watcher's subset must never call this: it would forget every row
    /// outside that report and re-read the lot on the next boot.
    async fn forget_entries(&self, _paths: &[String]) {}
    fn register_deferred_mirror(&self, mirror: DeferredMirror<Tail>);
    /// A transcript [`Self::is_claimed`] said belongs to one of this daemon's own chats: file the
    /// row linking the chat to it, if the chat has none yet (#1476). Not listed either way.
    ///
    /// **Defaulted to a no-op**, the behaviour before the repair existed.
    async fn attach_claimed(&self, _path: &Path, _location: &MirrorLocation, _machine_id: &str) {}
    /// A transcript CADRE's own host started that nothing claims: attach it to the stored
    /// conversation that ran it, when exactly one can have (#1476). It is listed afterwards either
    /// way — after a restart it is the only row that conversation has. `created_ms` is the file's
    /// creation time, which is part of the evidence.
    ///
    /// **Defaulted to a no-op**, the behaviour before the repair existed.
    async fn attach_orphan(
        &self,
        _path: &Path,
        _location: &MirrorLocation,
        _created_ms: Option<i64>,
        _machine_id: &str,
    ) {
    }
    /// Retire a mirror completely: emits `ended`, then drops the summary and any tailer.
    async fn drop_mirror(&self, session_id: &str);
    async fn refresh_liveness(&self);
    /// How far this session's tailer has read, or `None` when it has none.
    ///
    /// Half of the stall watchdog — see [`MirrorDiscovery::visit`]. Discovery knows the file's
    /// size; only the manager knows how much of it a tailer has consumed.
    ///
    /// **Defaulted to `None`, which disables the watchdog** rather than arming it. `None` reads as
    /// "there is no tailer to judge", and that is the honest answer for an embedder that does not
    /// implement this — arming a repair loop against an unimplemented accessor would restart every
    /// mirror on the machine, forever.
    fn tail_offset(&self, _session_id: &str) -> Option<u64> {
        None
    }
    /// Rebuild this session's tailer in place, preserving its offset and replay ring.
    ///
    /// The repair half. Defaulted to doing nothing, for the same reason as above.
    async fn remirror(&self, _session_id: &str) {}
}

/// The knobs. Exactly the shape design D7 proposes for `~/.cadre/config.json`'s `mirror` key, so
/// that reading one is a `serde` derive rather than a re-plumbing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MirrorTuning {
    /// Refuse to adopt a transcript older than this. **`None`, and `None` is the default**: a
    /// conversation the user had is a conversation they can open, whenever they had it.
    ///
    /// It defaulted to 24 hours, which on the machine this was reported from listed 6 of the 323
    /// conversations in one project and said nothing about the other 317. That was a **cost** bound
    /// and never a correctness one -- the design that introduced it calls the discovery set "live +
    /// recently-modified transcripts", and the 417 MB it was protecting was the eager
    /// `adapter.start()` that design D1 removed. What refuses a file that is not really a session is
    /// `locate()` and the `(mtime, size)` refusal memo, neither of which consults this.
    ///
    /// Kept as a knob, because `~/.cadre/config.json`'s `mirror.freshnessHours` is a file users
    /// already have, and someone who set it meant it.
    pub freshness: Option<Duration>,
    pub idle: Duration,
    pub poll: Duration,
    pub rescan: Duration,
    pub backfill_bytes: Option<u64>,
    /// Cap on the listed set across all sources. **`None`, and `None` is the default**: see
    /// [`Self::freshness`]. It was 200, which is a silent truncation the moment a machine has more
    /// history than that -- and with the freshness window gone it would have become the binding
    /// constraint immediately.
    ///
    /// A summary is ~600 bytes, so an uncapped roster costs about that per conversation on the disk:
    /// ~1.5 MB for the 2,507-file corpus measured. `max_listed_mirrors` remains for anyone who wants
    /// the ceiling back.
    pub max_listed_mirrors: Option<usize>,
    /// How many transcripts [`MirrorDiscovery::start`] adopts before it returns, newest first.
    ///
    /// **A boot-latency knob, not a cap**: everything beyond it is adopted by a task that starts
    /// immediately afterwards, so the reachable set is the same either way. See
    /// [`DEFAULT_INITIAL_ADOPT`] for how the number was chosen.
    pub initial_adopt: usize,
}

impl Default for MirrorTuning {
    fn default() -> Self {
        Self {
            freshness: None,
            idle: DEFAULT_IDLE,
            poll: DEFAULT_POLL,
            rescan: DEFAULT_RESCAN,
            backfill_bytes: None,
            max_listed_mirrors: None,
            initial_adopt: DEFAULT_INITIAL_ADOPT,
        }
    }
}

/// Wall-clock milliseconds. Injected so tests need no filesystem clock — `nowMs` in the
/// TypeScript.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

pub struct MirrorDiscoveryOptions<Tail> {
    pub manager: Arc<dyn MirrorManager<Tail>>,
    /// Per-vendor scan sources (Claude, Codex, …). Roots must be disjoint; see [`MirrorSource`].
    pub sources: Vec<MirrorSource<Tail>>,
    pub machine_id: String,
    /// Binding that owns discovered conversations. `None` keeps them local-only.
    pub binding_id: Option<String>,
    /// Whether a conversation running in this directory may be **published** over the binding.
    ///
    /// Discovery scans the whole vendor root by design (DESIGN §11): that is what lets somebody find
    /// and adopt their own conversations without registering anything first, and it is right for the
    /// list on the machine itself. It was never a decision about what leaves the machine — but it
    /// became one when 3R added machine sharing, because every mirror was stamped with the one
    /// binding and [`SessionManager::list_session_summaries_for`] filters by binding and not by
    /// project. So a sharee saw every conversation on the box, including folders nobody had shared.
    /// Measured on the machine this was reported from: 197 of 483 published sessions were outside
    /// every registered folder, across 57 directories.
    ///
    /// `None` means every directory is publishable, which is the previous behaviour and what an
    /// embedder with no project registry should get — a local-only daemon has no binding to publish
    /// over anyway, so the permissive default cannot widen anything on its own.
    ///
    /// Consulted per conversation, at registration. It decides only whether the *binding* is
    /// attached: an out-of-scope conversation is still discovered, still tailed, still listed on the
    /// local socket. Nothing about it is hidden from the person at the keyboard.
    pub publish_scope: Option<PublishScope>,
    /// Which binding owns a publishable conversation, decided per directory (#203 SD).
    ///
    /// When set it replaces [`Self::binding_id`]: one daemon can carry several accounts' bindings,
    /// and stamping every mirror with one of them -- the first, by file name -- filed a session a
    /// human started in account B's folder under account A. [`Self::publish_scope`] still runs
    /// first, so a directory outside every registered folder stays local whatever this answers.
    /// `None` keeps the single-binding behaviour, for embedders with one binding or none.
    pub route: Option<MirrorRoute>,
    pub tuning: MirrorTuning,
    pub now_ms: Option<Clock>,
}

/// Answers "may a conversation in this directory be published?" — see
/// [`MirrorDiscoveryOptions::publish_scope`].
///
/// A callback rather than a list of paths because the answer changes while the daemon runs: a folder
/// registered after boot has to start publishing its conversations without a restart, and a folder
/// removed has to stop.
pub type PublishScope = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// Which binding a publishable conversation running in this directory belongs to (#203 SD).
///
/// `None` keeps it local. See [`MirrorDiscoveryOptions::route`].
pub type MirrorRoute = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// One tracked transcript, as a reader outside this module sees it.
///
/// The projection exists so `session.search` can enumerate every human-started session's transcript
/// **without walking the vendor roots again**. `MirrorLocator::locate` walks a root per call, so
/// resolving the roster one session at a time is quadratic in the number of sessions; discovery has
/// already paid for this index and keeps it fresh, so the search borrows it.
///
/// A projection rather than a borrow of [`Tracked`] because the fields a searcher needs are the
/// stable four, and handing out the internal struct would make every future field of it part of a
/// public contract.
#[derive(Clone, Debug)]
pub struct TrackedTranscript {
    pub path: PathBuf,
    pub session_id: String,
    /// From the disjoint source root that owns the path, not from the file's contents.
    pub vendor: Vendor,
    /// The transcript's own mtime, so a search can order and date-filter targets without a `stat`.
    pub modified_ms: i64,
    /// False for an entry dropped from the roster to stay under `max_listed_mirrors`. It is still
    /// searchable — being too old to *show* is not a reason to be unfindable — and reported so a
    /// caller that wants roster parity can filter.
    pub listed: bool,
}

/// One tracked transcript file.
#[derive(Clone, Debug)]
struct Tracked {
    session_id: String,
    /// Insertion order, and the reason it is stored rather than implied.
    ///
    /// The TypeScript's `tracked` is a `Map`, which iterates in insertion order, so `makeRoom`'s
    /// `entry.lastActivityMs < victim.lastActivityMs` (**strict**) breaks a tie by keeping the
    /// first-inserted candidate, and `checkIdle` emits its `ended` events in adoption order. A
    /// `HashMap` iterates arbitrarily, so without this a tie -- which is the *common* case, since
    /// every mirror adopted in one sweep shares that sweep's `now` -- would evict an arbitrary
    /// session, and a different one on each run. Ordering by `(last_activity_ms, seq)` reproduces
    /// the `Map` exactly.
    seq: u64,
    last_size: u64,
    last_activity_ms: i64,
    /// The transcript file's mtime as of the last stat. Distinct from `last_activity_ms`, which
    /// is this daemon's clock at the moment it *noticed*: the file may have been written while
    /// the daemon was down, and "when was this session last worked on" is a question only the
    /// file can answer.
    modified_ms: i64,
    /// The transcript's creation time as of adoption, where the filesystem records one. Never
    /// re-read: a file is created once, so the answer cannot improve.
    created_ms: Option<i64>,
    /// True once *this daemon* has seen the file grow. Until then `last_activity_ms` is only the
    /// moment of adoption and says nothing about the session, which is why [`Self::modified_ms`]
    /// is consulted instead; after it, growth is the better signal and the mtime is not consulted
    /// at all. Keeping the two eras apart is what stops a stat whose mtime somehow trailed its own
    /// size from ending a session the daemon just watched being written.
    seen_growth: bool,
    /// The tailer's published byte offset as of the previous sweep, and how many consecutive
    /// sweeps have found it **frozen while the file grew**.
    ///
    /// A tailer polls four times a second and reads in megabyte chunks, so across a 15-second
    /// sweep interval a healthy one is at end-of-file whenever the writer pauses for an instant.
    /// One that has stopped — for whatever reason, and the reasons are what this cannot see —
    /// leaves its offset exactly where it was while the transcript goes on growing. That pair is
    /// the signature, and neither half means anything alone: an idle conversation has a frozen
    /// offset and a still file, and a busy one has a moving offset and a growing file.
    ///
    /// Two strikes rather than one, because a single sweep can land in a genuine gap — a tailer
    /// mid-read of a large append, or one materialised in the same instant the sweep ran.
    tail_offset: Option<u64>,
    stall_strikes: u8,
    status: MirrorStatus,
    /// False once the summary was dropped to stay under `max_listed_mirrors`. The entry stays
    /// tracked so the next sweep does not re-adopt it and thrash the roster.
    listed: bool,
    /// The size this transcript had when its title was last derived, or `None` for "never".
    ///
    /// The memo that makes [`MirrorDiscovery::derive_titles`] affordable on a 15-second interval: a
    /// title costs a read of the file's end *and* possibly a quarter-megabyte of its start, and
    /// re-paying that for 573 unchanged transcripts every rescan would be several percent of a core
    /// spent re-deriving strings that cannot have changed.
    ///
    /// Growth is the trigger, for the same reason it is discovery's signal for everything else —
    /// and it has to be a trigger rather than a one-shot, because Claude *rewrites* its `ai-title`
    /// as a conversation develops. A live session's title therefore refreshes at most once per full
    /// sweep, which is the resolution the row's other fields already have.
    ///
    /// The size is recorded from *before* the read, so a file appended to during it is re-derived
    /// next time rather than memoised at a length it never had.
    titled_size: Option<u64>,
    indexed_title: Option<String>,
    /// The directory this conversation runs in, as `locate` read it at adoption.
    ///
    /// Held so [`MirrorDiscovery::derive_titles`] can ask
    /// [`MirrorDiscoveryOptions::publish_scope`] whether a derived title may be *persisted* — issue
    /// #485. Kept here rather than re-read because `locate` walks a root per call, and re-locating
    /// every candidate on every derive pass would make a 15-second interval quadratic in the corpus.
    ///
    /// Stored rather than the *answer* to the scope question, deliberately: the scope moves while the
    /// daemon runs (a folder registered after boot must start publishing without a restart), so
    /// caching the verdict would freeze it. The directory is the stable fact; the predicate is asked
    /// fresh every pass. Same reason `publish_scope` is a callback rather than a list of paths.
    cwd: String,
}

/// Everything mutable, in one lock.
///
/// **The lock is never held across an `await`.** It does not need to be: `scan_once` and
/// `scan_paths` are both behind the re-entrancy guard, so at most one `visit` is in flight at a
/// time and the sequence "read the entry, do I/O, write it back" is as atomic as the
/// TypeScript's single-threaded equivalent. Holding it across `locate()` — a file read — would
/// block `check_idle` and every other reader for the duration.
#[derive(Default)]
struct State {
    /// Keyed by file path.
    tracked: HashMap<PathBuf, Tracked>,
    /// Next value for [`Tracked::seq`]. Monotonic for the life of the process.
    next_seq: u64,
    /// Paths whose stem is claimed (CADRE spawned it, or it was awakened/taken over). **Never
    /// evicted**: a transcript path is stable for a session's lifetime and takeover claims
    /// persist. This is half of the footprint design's §3.4; see the module docs for the size.
    claimed_paths: HashSet<PathBuf>,
    /// Paths `locate` refused, keyed to the `(mtime, size)` it refused at. Re-checked whenever
    /// either moves, and dropped by a full sweep once the path is gone or has aged out of the
    /// freshness window — so unlike `claimed_paths` this one is bounded. Without it every refused
    /// file is re-opened and re-parsed on each sweep, and once the agent-session rules are in
    /// place the refused files outnumber the adopted ones.
    ///
    /// Size is in the key because mtime alone cannot see a completing write: a transcript whose
    /// first line is half-written parses to nothing, and if the rest of that line lands inside the
    /// same millisecond the mtime does not move. Before the memo the next sweep retried and
    /// adopted it; keyed on mtime alone it would stay invisible while the file sat still.
    rejected: HashMap<PathBuf, (i64, u64)>,
    /// Native session ids currently flagged `transcriptUnavailable: true` by an app index (#998 §4).
    unavailable: HashSet<String>,
}

/// Discovers transcripts under each vendor source's roots and registers each into the manager.
///
/// `scan_once`, `scan_paths` and `check_idle` are deterministic and unit-tested directly;
/// `start`/`stop` drive them on native recursive watchers plus an interval.
pub struct MirrorDiscovery<Tail> {
    opts: MirrorDiscoveryOptions<Tail>,
    now_ms: Clock,
    state: Mutex<State>,
    /// Re-entrancy guard. `scan_once` is invoked un-awaited from the interval *and* from the
    /// watcher flush; without this, two overlapping runs could both adopt the same new file and
    /// orphan a duplicate mirror registration. `compare_exchange` is what makes the check-and-set
    /// atomic here, which in the TypeScript is free because the runtime is single-threaded.
    scanning: AtomicBool,
    /// Paths reported changed since the last flush, and whether a watcher reported a change it
    /// could not name (which needs a full sweep instead).
    pending: Mutex<HashSet<PathBuf>>,
    pending_sweep: AtomicBool,
    pending_titles: AtomicBool,
    /// Signalled by the watcher callback; awaited by the flush task. `Notify` stores one permit,
    /// so an event that arrives while the task is mid-flush is not lost.
    wakeup: tokio::sync::Notify,
    /// The live watchers and background tasks, dropped by [`MirrorDiscovery::stop`].
    running: Mutex<Option<Running>>,
}

struct Running {
    _watchers: Vec<RootWatcher>,
    _index_watchers: Vec<IndexWatcher>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl<Tail: Send + 'static> MirrorDiscovery<Tail> {
    #[must_use]
    pub fn new(opts: MirrorDiscoveryOptions<Tail>) -> Self {
        let now_ms = opts.now_ms.clone().unwrap_or_else(|| Arc::new(now_ms));
        Self {
            opts,
            now_ms,
            state: Mutex::new(State::default()),
            scanning: AtomicBool::new(false),
            pending: Mutex::new(HashSet::new()),
            pending_sweep: AtomicBool::new(false),
            pending_titles: AtomicBool::new(false),
            wakeup: tokio::sync::Notify::new(),
            running: Mutex::new(None),
        }
    }

    /// One deterministic scan pass over every root: adopt every new transcript, refresh activity,
    /// then title whatever needs it. This is the safety net; watchers drive the common case.
    ///
    /// **Adoption first, titles second, and never interleaved.** Both halves walk the same set
    /// newest-first, so splitting them means the roster fills at the speed it filled before titles
    /// existed and the labels follow it down the list — rather than every row waiting on a transcript
    /// read before the row *after* it can appear.
    pub async fn scan_once(&self) {
        self.sweep(usize::MAX).await;
        self.derive_titles().await;
    }

    /// The boot pass: adopt at most `budget` new transcripts, newest first, and **derive no titles**.
    ///
    /// Named rather than inlined into [`Self::start`] because "the boot pass reads no transcript
    /// bodies" is the constraint #435 bought and #436 must not spend. A test can call this and assert
    /// the title seam was never touched; it could not assert that about a private call inside `start`.
    ///
    /// Returns how many new transcripts it left behind, or `None` when another sweep held the guard —
    /// see [`Self::sweep`], where the distinction is load-bearing.
    pub async fn adopt_recent(&self, budget: usize) -> Option<usize> {
        self.sweep(budget).await
    }

    /// Derive a title for every listed mirror that has none, or whose transcript has grown since the
    /// last one, and hand each to the manager.
    ///
    /// **Newest first**, like adoption and for the same reason: a machine with years of history
    /// titles the conversations somebody is looking at before the ones nobody has opened since spring.
    ///
    /// Under the scan guard, so it never runs beside a sweep. A wakeup that arrives mid-pass is not
    /// lost — it queues, and the flush retries — and a `derive_titles` that loses the guard simply
    /// returns, because the next full sweep will find the same untitled entries.
    ///
    /// Unlisted entries are skipped: `make_room` dropped their summary, so there is nothing for a
    /// title to land on. They are re-titled by [`Self::relist`] clearing the memo.
    ///
    /// # What bounds it
    ///
    /// The batch is **one entry per listed mirror that is untitled or has grown**, which on the first
    /// pass after boot is the whole roster and afterwards is only what somebody is writing. Both halves
    /// are worth stating, because a reader seeing an unpaged `Vec` over an uncapped roster is right to
    /// ask (an independent review did):
    ///
    /// * **Memory** is a tuple per candidate — ~150 bytes over 575 conversations on the corpus measured,
    ///   held for the length of one pass. Bounded by the filesystem in exactly the way [`Tracked`] and
    ///   `claimed_paths` are, and two orders of magnitude smaller than either, since it lives for a pass
    ///   rather than for the process.
    /// * **Disk** is bounded by [`Tracked::titled_size`], not by the roster. The first pass pays a tail
    ///   read per conversation plus a head read for those with no vendor title — measured at ~250 ms for
    ///   575, off the boot path. Every pass after it collects only what grew: on a machine with a
    ///   handful of live agents that is a handful of files per 15-second rescan, and on an idle one it is
    ///   nothing at all and the pass returns without opening a file.
    ///
    /// It is deliberately **not** paged or capped. A cap would leave entries untitled with nothing to
    /// retry them except a growth that may never come, which is the silent truncation #435 removed
    /// wearing a different hat.
    pub async fn derive_titles(&self) {
        let Some(_guard) = ScanGuard::acquire(&self.scanning) else {
            return;
        };
        let mut indexes = Vec::new();
        let mut unavailable_all = HashSet::new();
        for source in &self.opts.sources {
            if self.opts.manager.vendor_enabled(source.vendor) {
                if let Some(index) = source.locate.indexed_titles().await {
                    indexes.push((source.vendor, index));
                }
                if let Some(unavailable) = source.locate.unavailable_sessions().await {
                    unavailable_all.extend(unavailable.iter().cloned());
                }
            }
        }
        // Any session the desktop app marked `transcriptUnavailable: true` must not stay surfaced
        // as live unless a live process actually holds it (#998 §4).
        let occupied_unavailable: HashSet<String> = unavailable_all
            .iter()
            .filter(|id| self.opts.manager.is_occupied(id))
            .cloned()
            .collect();
        let mut end_unavailable = Vec::new();
        let mut want: Vec<_> = {
            let mut state = self.state.lock().expect("mirror state");
            state.unavailable = unavailable_all;
            let State {
                tracked,
                unavailable,
                ..
            } = &mut *state;
            // **Inherit the memo before consulting it.** `titled_size` is in-memory and a restart
            // rebuilds `tracked` from a filesystem walk, so without this every boot re-derives every
            // transcript — the exact work `crate::mirror_title` was added to stop paying twice.
            // Backfilled here rather than where the entry is created because this is the only reader
            // of the field, so one lookup per entry per boot covers it and nothing else has to know.
            for entry in tracked.values_mut() {
                if entry.titled_size.is_none() {
                    entry.titled_size = self.opts.manager.derived_size(&entry.session_id);
                }
                if entry.listed
                    && entry.status == MirrorStatus::Running
                    && unavailable.contains(&entry.session_id)
                    && !occupied_unavailable.contains(&entry.session_id)
                {
                    entry.status = MirrorStatus::Ended;
                    end_unavailable.push((entry.seq, entry.session_id.clone()));
                }
            }
            tracked
                .iter_mut()
                .filter_map(|(path, entry)| {
                    if !entry.listed {
                        return None;
                    }
                    let indexed = self.source_for(path).and_then(|source| {
                        indexes
                            .iter()
                            .find(|(vendor, _)| *vendor == source.vendor)
                            .and_then(|(_, titles)| titles.get(&entry.session_id))
                    });
                    let changed = entry.indexed_title.as_ref() != indexed;
                    if !changed
                        && (indexed.is_some()
                            || entry.titled_size.is_some_and(|at| entry.last_size <= at))
                    {
                        return None;
                    }
                    entry.indexed_title = indexed.cloned();
                    Some((
                        path.clone(),
                        entry.session_id.clone(),
                        entry.last_size,
                        entry.modified_ms,
                        entry.cwd.clone(),
                        indexed.cloned(),
                    ))
                })
                .collect()
        };
        end_unavailable.sort_unstable_by_key(|(seq, _)| *seq);
        for (_, session_id) in end_unavailable {
            self.opts
                .manager
                .mark_status(&session_id, MirrorStatus::Ended);
        }
        // Path as the tiebreak, as in `sweep`: two transcripts written in the same millisecond must
        // not reorder between passes.
        want.sort_by(|left, right| right.3.cmp(&left.3).then_with(|| left.0.cmp(&right.0)));
        let mut phase = crate::timing::Phase::start("mirror.derive_titles");
        if let Some(phase) = phase.as_mut() {
            phase.detail(format!("n={}", want.len()));
        }
        // Derive titles in small newest-first chunks so file reads overlap without breaking
        // deterministic newest-first publication order.
        const TITLE_DERIVE_CONCURRENCY: usize = 8;
        let mut pending_items = want.into_iter().peekable();
        while pending_items.peek().is_some() {
            let chunk: Vec<_> = pending_items
                .by_ref()
                .take(TITLE_DERIVE_CONCURRENCY)
                .collect();
            let resolved = futures::future::join_all(chunk.into_iter().map(
                |(path, session_id, size, _, cwd, indexed)| async move {
                    let locate = self
                        .source_for(&path)
                        .filter(|source| self.opts.manager.vendor_enabled(source.vendor))
                        .map(|source| Arc::clone(&source.locate))?;
                    if let Some(title) = indexed {
                        return Some((path, session_id, size, cwd, Some(title), true));
                    }
                    let title = locate.title(&path).await;
                    Some((path, session_id, size, cwd, title, false))
                },
            ))
            .await;

            for item in resolved.into_iter().flatten() {
                let (path, session_id, size, cwd, title, from_index) = item;
                if from_index {
                    if let Some(title) = title {
                        self.opts.manager.mark_title(&session_id, Some(&title));
                    }
                    continue;
                }
                let first_attempt = {
                    // Recorded whether or not a title was found. A transcript with neither a vendor title
                    // nor a human turn is a real answer, and re-asking it on every sweep for the life of
                    // the daemon would be the one case that pays the full read budget forever.
                    let mut state = self.state.lock().expect("mirror state");
                    let Some(entry) = state.tracked.get_mut(&path) else {
                        continue;
                    };
                    let first = entry.titled_size.is_none();
                    entry.titled_size = Some(size);
                    first
                };
                if title.is_none() && first_attempt {
                    self.opts.manager.mark_title(&session_id, None);
                }
                if let Some(title) = title {
                    self.opts.manager.mark_title(&session_id, Some(&title));
                    self.opts
                        .manager
                        .remember_title(&session_id, &title, size, &cwd)
                        .await;
                }
            }
        }
    }

    /// A sweep that adopts at most `budget` **new** transcripts, most recently modified first, and
    /// reports how many it left behind — or `None` when another sweep held the guard and this one
    /// did not run at all.
    ///
    /// The `None` is load-bearing rather than tidy. Folding it into `Some(0)` would tell
    /// [`MirrorDiscovery::start`] "there is nothing left to hydrate" on the one path where the
    /// opposite is true — nothing was adopted — and the history would then wait for the next rescan
    /// tick instead of starting immediately. (Raised by an independent review.)
    ///
    /// The budget exists for one caller — [`MirrorDiscovery::start`] — and for one reason: with the
    /// freshness window gone, the candidate set is the whole corpus rather than a day of it, and a
    /// cold first sweep over 2,507 transcripts is seconds of disk. Blocking the daemon's boot on all
    /// of it would trade a silent cap for a startup nobody would accept, so boot takes the recent
    /// slice and the rest is hydrated behind it.
    ///
    /// **Refreshes are never budgeted.** A tracked path costs a `stat` and no read, and skipping one
    /// would stall the `modifiedAt` of a session somebody is watching right now — which is the
    /// opposite of what a budget is for. Only adoption, which costs a `locate`, is rationed.
    ///
    /// Ordering is by mtime descending, which is *not* how the walk yields files. That is the whole
    /// point: a budget applied in `readdir` order would hydrate whichever project happens to sort
    /// first in the filesystem, and the answer to "which conversations matter now" is the recent
    /// ones. It also makes the partial state a client sees during hydration the useful end of the
    /// list rather than an arbitrary sample of it.
    async fn sweep(&self, budget: usize) -> Option<usize> {
        let _guard = ScanGuard::acquire(&self.scanning)?;
        let now = (self.now_ms)();
        let mut seen = HashSet::new();
        // Whether every root enumerated cleanly. Retirement below depends on it: see `find_jsonl`.
        let mut complete = true;
        // Enumerate and `stat` everything before visiting anything. Two reasons, and the first is
        // the pre-existing one: `visit` awaits, and interleaving that with the tree walk would
        // change which files a concurrently-written directory yields. The second is the ordering
        // above — mtime is what sorts, and a `stat` is what supplies it.
        let mut sweep_phase = crate::timing::Phase::start("mirror.sweep");
        let mut candidates: Vec<(usize, PathBuf, StatInfo)> = Vec::new();
        {
            let mut walk_ms = 0.0f64;
            let mut stat_ms = 0.0f64;
            for (index, source) in self.opts.sources.iter().enumerate() {
                if !self.opts.manager.vendor_enabled(source.vendor) {
                    // An unscanned root says nothing about whether its transcripts were deleted.
                    complete = false;
                    continue;
                }
                for root in &source.roots {
                    let mut paths = Vec::new();
                    let at = std::time::Instant::now();
                    complete &= walk::find_jsonl(root, |path| paths.push(path)).await;
                    walk_ms += at.elapsed().as_secs_f64() * 1000.0;
                    let at = std::time::Instant::now();
                    // Recorded for **every** path the walk yielded, including one that fails the
                    // `stat` below. `seen` is what retirement consults, and a file that exists but
                    // could not be stat'ed this pass is not a file that is gone.
                    for path in &paths {
                        seen.insert(path.clone());
                    }
                    // A file that vanished between the walk and the `stat` is simply not there;
                    // `visit` took the same view when it did its own stat.
                    for (path, info) in stat_all(paths).await {
                        candidates.push((index, path, info));
                    }
                    stat_ms += at.elapsed().as_secs_f64() * 1000.0;
                }
            }
            if crate::timing::enabled() {
                eprintln!(
                    "[cadred] timing mirror.walk {walk_ms:.1}ms mirror.stat {stat_ms:.1}ms \
                     files={}",
                    candidates.len()
                );
            }
        }
        let tracked: HashSet<PathBuf> = {
            let state = self.state.lock().expect("mirror state");
            state.tracked.keys().cloned().collect()
        };
        // Newest first, with the path as the tiebreak so two transcripts written in the same
        // millisecond -- which a burst of `cadre run` produces -- do not reorder between sweeps.
        candidates.sort_by(|(_, left_path, left), (_, right_path, right)| {
            right
                .modified_ms
                .cmp(&left.modified_ms)
                .then_with(|| left_path.cmp(right_path))
        });
        let mut left_behind = 0usize;
        let mut spent = 0usize;
        let visit_at = std::time::Instant::now();
        for (index, path, info) in candidates {
            if !tracked.contains(&path) {
                // **Only a read is rationed, and a remembered answer is not a read.**
                //
                // The budget exists because adoption costs a `locate`; that is the sentence this
                // whole mechanism rests on. Once [`crate::mirror_entry`] can answer for an unchanged
                // file, adopting it is a map lookup, and charging the boot slice for one would leave
                // conversations off the first roster to protect against work nobody is doing.
                //
                // This is what makes the roster *complete* on a warm boot rather than merely fast:
                // `initial_adopt` is 64, a real machine has hundreds of conversations, and before
                // this the rest arrived over the following seconds no matter how well-known they
                // were. A cold boot is unchanged — nothing is remembered, so every candidate is a
                // miss and the slice bounds them exactly as it did.
                let remembered = self
                    .opts
                    .manager
                    .cached_entry(
                        &path,
                        self.opts.sources[index].vendor,
                        info.size,
                        info.modified_ms,
                    )
                    .is_some();
                if !remembered {
                    if spent >= budget {
                        left_behind += 1;
                        continue;
                    }
                    spent += 1;
                }
            }
            self.visit(&self.opts.sources[index], &path, &info, now)
                .await;
        }
        if let Some(phase) = sweep_phase.as_mut() {
            // `adopted` is the count that costs a `locate`; the rest of the visits are a `stat`
            // comparison and no read at all. Reported separately because a sweep that is slow
            // because it adopted 400 new transcripts is a different problem from one that is slow
            // with nothing to adopt.
            phase.detail(format!(
                "visit={:.1}ms adopted={spent} deferred={left_behind}",
                visit_at.elapsed().as_secs_f64() * 1000.0
            ));
        }
        // A full sweep is authoritative about what exists, so it is the one place that can retire a
        // refusal. Two reasons to drop one: the path is gone, or it has aged past a configured
        // freshness window, where `visit` returns before `adopt` and so would never consult the memo
        // again. `scan_paths` must never prune — it visits a subset by definition, and would forget
        // every refusal outside the watcher's report.
        //
        // **With no window — the default — this map is bounded by the filesystem instead.** It used
        // to be bounded by the window, which was the tighter of the two; it is now one entry per
        // refused *file on disk*, which on the corpus measured (2,507 transcripts, ~1,500 of them
        // refused as subagent files or non-interactive rollouts) is a few hundred kilobytes and
        // cannot grow with uptime. The same shape as `tracked`, and the same argument.
        // **A mirror whose file is gone is retired here, and only here.** `drop_mirror` existed with
        // exactly one caller — `make_room`, evicting on the listed cap — so a session whose transcript
        // had been deleted stayed in the roster across every later sweep: measured on a real machine,
        // where `cadre ps` kept listing a session whose file had been removed a quarter of an hour and
        // many sweeps earlier. The roster grew and never shrank, and every ghost was a session an
        // attach could not do anything with.
        //
        // The same reason the refusal memo is pruned only here: a full sweep is authoritative about
        // what exists, and `scan_paths` visits a subset by definition — pruning there would retire
        // every mirror outside the watcher's report.
        //
        // A claimed path is exempt. That is CADRE's own session, live or taken over, and its presence
        // in the roster is not a claim about a file: deleting a transcript out from under a running
        // agent must not remove the session from the roster while the process is still there.
        let vanished: Vec<String> = {
            let mut state = self.state.lock().expect("mirror state");
            let freshness = self.opts.tuning.freshness;
            state.rejected.retain(|path, &mut (mtime, _)| {
                seen.contains(path) && !stale(freshness, mtime, now)
            });
            // **Nothing is retired on an incomplete sweep.** A root this process could not enumerate
            // yields no paths, and treating that as "every mirror under it is gone" would let one
            // permission error or an unmounted home wipe the roster. The refusal memo above is
            // different: forgetting a refusal only costs a re-parse. (Raised by an independent review.)
            if !complete {
                Vec::new()
            } else {
                let gone: Vec<PathBuf> = state
                    .tracked
                    .keys()
                    .filter(|path| !seen.contains(*path) && !state.claimed_paths.contains(*path))
                    .cloned()
                    .collect();
                let mut retired = Vec::new();
                for path in gone {
                    let Some(tracked) = state.tracked.remove(&path) else {
                        continue;
                    };
                    // Only if no surviving path still stands for that session. A session id is a
                    // filename stem, so two roots *could* hold the same one, and dropping the manager's
                    // entry while a live path still tracks it would leave the survivor unrepairable.
                    // (Also raised by that review.)
                    if state
                        .tracked
                        .values()
                        .any(|other| other.session_id == tracked.session_id)
                    {
                        continue;
                    }
                    retired.push(tracked.session_id);
                }
                retired
            }
        };
        // Awaited with the lock released, like every other `drop_mirror` on this path.
        for session_id in vanished {
            self.opts.manager.drop_mirror(&session_id).await;
        }
        // And the remembered `locate` answers for files that are gone — the durable half of the
        // retirement above, under the same `complete` guard and for a sharper reason. Nothing else
        // ever revisits a row whose file has been deleted: the cache is consulted by path, and a path
        // that no longer exists is never a candidate again. Left alone it is a permanent leak bounded
        // only by `DEFAULT_MIRROR_ENTRY_CAP`, which is a bound on the damage rather than a cleanup.
        //
        // Restricted to paths under a root **this build knows**, so a row belonging to a source that
        // was configured out — a vendor removed, a root changed — is kept rather than deleted by a
        // sweep that was never looking for it. Same instinct as `!complete` above: absence of
        // evidence is not evidence of absence, and the cost of keeping a stale row is one lookup.
        if complete {
            let gone: Vec<String> = self
                .opts
                .manager
                .cached_paths()
                .into_iter()
                .filter(|path| {
                    let path = Path::new(path);
                    self.source_for(path).is_some() && !seen.contains(path)
                })
                .collect();
            if !gone.is_empty() {
                self.opts.manager.forget_entries(&gone).await;
            }
        }
        Some(left_behind)
    }

    /// Handle exactly the paths a watcher reported, with no `readdir` sweep. A full sweep costs
    /// ~74 ms over 1,245 files; a live agent writes its transcript continuously, so sweeping per
    /// wakeup would burn several percent of a core.
    ///
    /// **No titles here either**, and for the same arithmetic: a wakeup fires per write, so deriving
    /// a title on each one would read the tail of a growing transcript at typing speed. A newly
    /// adopted conversation is titled by the next full sweep, which is at most `rescan` (15 s) away.
    pub async fn scan_paths(&self, paths: impl IntoIterator<Item = PathBuf>) {
        let Some(_guard) = ScanGuard::acquire(&self.scanning) else {
            return;
        };
        let now = (self.now_ms)();
        for path in paths {
            // Unbudgeted, and it must stay that way: a watcher reported this file *because it just
            // changed*, which is the strongest signal there is that somebody is working in it.
            if let Some(source) = self.source_for(&path) {
                let Some(info) = safe_stat(&path).await else {
                    continue;
                };
                self.visit(source, &path, &info, now).await;
            }
        }
    }

    /// How long a transcript may stay quiet before it stops counting as live.
    ///
    /// One accessor rather than the same `try_from` at each site, so [`Self::check_idle`] and
    /// [`Self::initial_status`] cannot come to disagree about the window — they are two askings of
    /// one question, at two moments.
    fn idle_ms(&self) -> i64 {
        i64::try_from(self.opts.tuning.idle.as_millis()).unwrap_or(i64::MAX)
    }

    /// The status a transcript **enters the roster with**. See [`DeferredMirror::status`].
    ///
    /// This is [`Self::check_idle`]'s `untouched` arm with its first conjunct already discharged:
    /// nothing has been observed growing at adoption, so `!seen_growth` holds by construction and
    /// the file's own mtime is the only witness there is. Which is the point — it is a witness the
    /// daemon has *before* it publishes, and publishing a guess it will retract a sweep later is
    /// what put a page of green dots on a cold boot.
    fn initial_status(&self, now: i64, modified_ms: i64) -> MirrorStatus {
        if now - modified_ms > self.idle_ms() {
            MirrorStatus::Ended
        } else {
            MirrorStatus::Running
        }
    }

    /// Flip mirrors with no growth within `idle` to ended — unless a live process holds them.
    ///
    /// **Occupancy outranks growth** (#998 §4, owner decision 2026-10-26). A conversation a live
    /// `claude` or `codex` process holds is `running` however long it has been quiet, and one that
    /// had already been ended by the idle window flips back to `running` when a process is found
    /// holding it. Only once nothing holds it does the idle window decide, as before. The question
    /// is [`MirrorManager::is_occupied`], asked of the snapshot the liveness refresh just before
    /// every call of this left behind, so a process that exits ends its quiet mirror on the next
    /// pass.
    ///
    /// Phase-2 tradeoff: flipping a mirror to ended deliberately does **not** stop its tailer, so
    /// if the file grows again `scan_once` flips it back to running seamlessly. A tailer only
    /// exists for a mirror someone attached to, and the manager evicts the least-recently-attached
    /// one when `maxLiveMirrors` is reached, so idle polling is bounded by that cap rather than by
    /// the freshness window.
    ///
    /// A transcript that was already quiet when it was adopted is registered ended by
    /// [`Self::initial_status`], which runs before any liveness refresh and so cannot see an
    /// occupant; if a process does hold it, the first pass of this after the refresh puts it right.
    pub fn check_idle(&self) {
        let now = (self.now_ms)();
        let idle_ms = self.idle_ms();
        let disabled_roots: Vec<&PathBuf> = self
            .opts
            .sources
            .iter()
            .filter(|source| !self.opts.manager.vendor_enabled(source.vendor))
            .flat_map(|source| &source.roots)
            .collect();
        // Asked **outside** the mirror lock: the manager answers under its own state lock, and
        // holding ours across a call into it would be the lock-order hazard the callbacks below
        // already avoid. A mirror whose occupancy changes between the two reads is decided on the
        // older answer and corrected on the next pass.
        let listed: Vec<String> = {
            let state = self.state.lock().expect("mirror state");
            state
                .tracked
                .values()
                .filter(|entry| entry.listed)
                .map(|entry| entry.session_id.clone())
                .collect()
        };
        let occupied: HashSet<String> = listed
            .into_iter()
            .filter(|session_id| self.opts.manager.is_occupied(session_id))
            .collect();
        let mut flips = Vec::new();
        {
            let mut state = self.state.lock().expect("mirror state");
            let State {
                tracked,
                unavailable,
                ..
            } = &mut *state;
            for (path, entry) in tracked.iter_mut() {
                if disabled_roots.iter().any(|root| path.starts_with(root)) {
                    continue;
                }
                if entry.listed && occupied.contains(&entry.session_id) {
                    if entry.status == MirrorStatus::Ended {
                        entry.status = MirrorStatus::Running;
                        flips.push((entry.seq, entry.session_id.clone(), MirrorStatus::Running));
                    }
                    continue;
                }
                if entry.status != MirrorStatus::Running {
                    continue;
                }
                if unavailable.contains(&entry.session_id) {
                    entry.status = MirrorStatus::Ended;
                    flips.push((entry.seq, entry.session_id.clone(), MirrorStatus::Ended));
                    continue;
                }
                // Two ways to be idle, and the second is the one a restart needs.
                // `last_activity_ms` is when *this daemon* last saw the file grow, so it only
                // starts counting at adoption: every transcript a fresh daemon adopts looks
                // active for a full idle window, however long it had actually been sitting
                // there. `modified_ms` is the file's own mtime, which answers "when was this
                // last worked on" without waiting to find out.
                let unseen = now - entry.last_activity_ms > idle_ms;
                // Only while growth has never been observed, so this can never overrule the
                // stronger signal: once the daemon has watched the file grow, `last_activity_ms`
                // decides alone. It also keeps the *filesystem's* clock out of the comparison for
                // every mirror the daemon is actually following.
                let untouched = !entry.seen_growth && now - entry.modified_ms > idle_ms;
                if unseen || untouched {
                    entry.status = MirrorStatus::Ended;
                    flips.push((entry.seq, entry.session_id.clone(), MirrorStatus::Ended));
                }
            }
        }
        // Sorted, because a `HashMap` is not a `Map`: the TypeScript emits these in adoption order
        // and a roster whose `ended` events reorder between runs is a difference a client can see.
        // The status flips happen under the lock and the callbacks after it -- calling out to the
        // manager while holding it would invite a deadlock through any handler that reads back.
        flips.sort_unstable_by_key(|(seq, _, _)| *seq);
        for (_, session_id, status) in flips {
            self.opts.manager.mark_status(&session_id, status);
        }
    }

    /// Whether a conversation in `cwd` may be published. See
    /// [`MirrorDiscoveryOptions::publish_scope`].
    ///
    /// Permissive when no scope was supplied, which is the previous behaviour and the right default
    /// for an embedder with no project registry to ask.
    fn binding_for(&self, cwd: &str) -> Option<String> {
        if !self.publishable(cwd) {
            return None;
        }
        match &self.opts.route {
            Some(route) => route(cwd),
            None => self.opts.binding_id.clone(),
        }
    }

    fn publishable(&self, cwd: &str) -> bool {
        self.opts
            .publish_scope
            .as_ref()
            .is_none_or(|scope| scope(cwd))
    }

    fn source_for(&self, path: &Path) -> Option<&MirrorSource<Tail>> {
        // Source roots are disjoint (see `MirrorSource`), so the first match owns it.
        //
        // **`Path::starts_with` is a component match; the TypeScript's `path.startsWith(root)` is
        // a string one, and they disagree.** With a root of `~/.claude/projects`, the TypeScript
        // also claims `~/.claude/projects-old/x.jsonl` -- a *sibling* whose name merely begins
        // with the root's -- and then locates and adopts it under that source's vendor and
        // adapter. This is the one place the port declines to reproduce the TypeScript exactly,
        // because reproducing it means running a Claude locator over a file in no Claude root.
        // Listed in the crate's TypeScript defect list, and pinned by
        // `a_sibling_directory_whose_name_starts_with_a_root_is_not_that_root`.
        self.opts
            .sources
            .iter()
            .find(|source| source.roots.iter().any(|root| path.starts_with(root)))
    }

    /// `info` is supplied by the caller rather than `stat`ed here: [`Self::sweep`] needs every
    /// candidate's mtime *before* it can decide the order to visit them in, and stat'ing twice for
    /// 2,507 files to keep the signature tidy is not a trade worth making.
    async fn visit(&self, source: &MirrorSource<Tail>, path: &Path, info: &StatInfo, now: i64) {
        if !self.opts.manager.vendor_enabled(source.vendor) {
            return;
        }
        if self
            .state
            .lock()
            .expect("mirror state")
            .claimed_paths
            .contains(path)
        {
            return;
        }
        let info = *info;

        let existing = self
            .state
            .lock()
            .expect("mirror state")
            .tracked
            .get(path)
            .cloned();

        if let Some(existing) = existing {
            if self.opts.manager.is_claimed(&existing.session_id) {
                self.state
                    .lock()
                    .expect("mirror state")
                    .claimed_paths
                    .insert(path.to_path_buf());
                return;
            }
            // Outside the growth branch below, and monotonic. Kept on the entry as well as on the
            // summary because an unlisted mirror has no summary to hold it.
            //
            // **A changed size is required, and that condition is a correction.** This used to ask
            // the mtime alone, reasoning that "a rewrite that does not grow the file is still
            // work". The premise is false against a real vendor: a `claude` process that is alive
            // but idle rewrites its transcript on an hourly timer and adds *nothing*. Measured —
            // pid 127664, alive 10.22 h, mtime exactly `creation + 10 h`; pid 163056, alive
            // 9.31 h, exactly `+ 9 h`; 23 of 1,337 transcripts within a second of a whole-hour
            // offset against 0.74 expected by chance, sub-second drift growing linearly with the
            // offset. For the conversation that prompted this the newest *record* is 15:41:31Z and
            // the file is stamped 20:00:18Z — four hours and nineteen minutes of nothing.
            //
            // So the roster dated a finished conversation to "5 minutes ago", and because
            // `check_idle`'s `untouched` arm reads this same field, the dot went green again for
            // five minutes out of every hour, for ever.
            //
            // `!=` rather than `>`: growth is not the claim being made here. A rewrite that
            // *shrinks* the file — a compaction — moved real content and should re-date the row;
            // what must not re-date it is a touch that moved no bytes at all. The one thing this
            // cannot see is a rewrite that lands on exactly the same byte count, which costs a
            // stale timestamp until the next real write and is the cheaper of the two errors.
            if info.modified_ms > existing.modified_ms && info.size != existing.last_size {
                if let Some(entry) = self
                    .state
                    .lock()
                    .expect("mirror state")
                    .tracked
                    .get_mut(path)
                {
                    entry.modified_ms = info.modified_ms;
                    // **Recorded here too, not only in the growth branch below.** That branch
                    // advances `last_size` on growth alone, so before this a transcript that
                    // *shrank* left a stale, larger `last_size` behind — and the size test above
                    // would then compare every later stat against a number the file has not had
                    // for hours, read a difference that is not a change, and re-date the row on
                    // exactly the bare touches this condition exists to ignore. `last_size` has to
                    // mean "the size when it was last seen to change" for that test to be sound.
                    entry.last_size = info.size;
                }
                self.opts
                    .manager
                    .mark_modified(&existing.session_id, &iso_8601(info.modified_ms));
            }
            if info.size > existing.last_size {
                // **The stall watchdog.** Asked here, in the growth branch, because a frozen offset
                // only means anything beside a file that is being written — see `Tracked::tail_offset`
                // for why neither half is a signal on its own.
                //
                // This is a repair rather than a diagnosis, and the distinction is deliberate. The
                // tail path is correct as far as every test in this workspace can reach: a line
                // appended after an attach arrives, an evicted mirror that is reopened resumes, and
                // a replay of 1,278 real transcripts through the thread reconstructor drops
                // nothing. What is *observed* is a daemon that has been up for hours delivering
                // nothing for a conversation a freshly started one delivers 264 events for. So
                // rather than guess at the mechanism, this watches the one invariant that must hold
                // whatever the mechanism is — a tailer on a growing file makes progress — and
                // rebuilds the tailer when it does not.
                let stalled = {
                    let previous_size = existing.last_size;
                    let offset = self.opts.manager.tail_offset(&existing.session_id);
                    let mut state = self.state.lock().expect("mirror state");
                    match (offset, state.tracked.get_mut(path)) {
                        (Some(offset), Some(entry)) => {
                            // Behind the size this sweep *already* saw, and not a byte further on
                            // than last time. Compared against the previous sweep's size rather
                            // than this one's, so a tailer that is merely mid-append is not accused.
                            let frozen =
                                offset < previous_size && entry.tail_offset == Some(offset);
                            entry.stall_strikes = if frozen {
                                entry.stall_strikes.saturating_add(1)
                            } else {
                                0
                            };
                            entry.tail_offset = Some(offset);
                            entry.stall_strikes >= STALL_STRIKES
                        }
                        // No tailer: a deferred mirror is *supposed* to read nothing.
                        (None, Some(entry)) => {
                            entry.tail_offset = None;
                            entry.stall_strikes = 0;
                            false
                        }
                        _ => false,
                    }
                };
                if stalled {
                    if let Some(entry) = self
                        .state
                        .lock()
                        .expect("mirror state")
                        .tracked
                        .get_mut(path)
                    {
                        entry.stall_strikes = 0;
                        entry.tail_offset = None;
                    }
                    eprintln!(
                        "[daemon] mirror {} stopped reading a transcript that is still growing; \
                         rebuilding its tailer",
                        existing.session_id
                    );
                    self.opts.manager.remirror(&existing.session_id).await;
                }
                {
                    let mut state = self.state.lock().expect("mirror state");
                    if let Some(entry) = state.tracked.get_mut(path) {
                        entry.last_size = info.size;
                        entry.last_activity_ms = now;
                        entry.seen_growth = true;
                    }
                }
                if !existing.listed {
                    self.relist(source, path).await;
                } else if existing.status == MirrorStatus::Ended {
                    if let Some(entry) = self
                        .state
                        .lock()
                        .expect("mirror state")
                        .tracked
                        .get_mut(path)
                    {
                        entry.status = MirrorStatus::Running;
                    }
                    self.opts
                        .manager
                        .mark_status(&existing.session_id, MirrorStatus::Running);
                }
            }
            return;
        }

        // Refused before, and unchanged since: `locate` would read the same bytes to the same
        // answer.
        {
            let mut state = self.state.lock().expect("mirror state");
            match state.rejected.get(path) {
                Some(&at) if at == (info.modified_ms, info.size) => return,
                Some(_) => {
                    state.rejected.remove(path);
                }
                None => {}
            }
        }

        if stale(self.opts.tuning.freshness, info.modified_ms, now) {
            return;
        }
        self.adopt(source, path, &info, now).await;
    }

    async fn adopt(&self, source: &MirrorSource<Tail>, path: &Path, info: &StatInfo, now: i64) {
        let StatInfo {
            size,
            modified_ms,
            created_ms,
        } = *info;
        // **The remembered answer first, and a file read only if there is none.** See
        // [`crate::mirror_entry`]: `locate` is a head read, `tracked` and `rejected` are in-memory
        // only, and so every restart re-read every transcript on the machine to learn what it had
        // already learned. A hit here is the whole of that saving; a miss costs what it always cost.
        //
        // Note which two things are cached together. A *refusal* is an answer as much as a location
        // is, and it is the majority one — roughly 1,500 of 2,507 files on the corpus measured are
        // subagent transcripts and non-interactive rollouts — so `Refused` short-circuits to the same
        // memo the uncached path writes below, rather than falling through to a read.
        let cached = self
            .opts
            .manager
            .cached_entry(path, source.vendor, size, modified_ms);
        let loc = match cached {
            Some(CachedLocate::Refused) => {
                self.state
                    .lock()
                    .expect("mirror state")
                    .rejected
                    .insert(path.to_path_buf(), (modified_ms, size));
                return;
            }
            Some(CachedLocate::Located(loc)) => loc,
            None => {
                let located = source.locate.locate(path).await;
                // Written whichever way it went, and **before** the claimed/tracked re-checks below:
                // those are about what this daemon is already doing with the session, which is not a
                // fact about the file and must not decide whether the file's own answer is kept.
                self.opts
                    .manager
                    .remember_entry(path, source.vendor, size, modified_ms, located.as_ref())
                    .await;
                let Some(loc) = located else {
                    self.state
                        .lock()
                        .expect("mirror state")
                        .rejected
                        .insert(path.to_path_buf(), (modified_ms, size));
                    return;
                };
                loc
            }
        };
        // Also inspect cached locations: older daemons already indexed these internal transcripts.
        // Keep the vendor file and located metadata. This heuristic refusal is process-local so
        // changing the filter later cannot leave a legitimate conversation permanently hidden.
        if is_provider_probe_cwd(&loc.cwd) {
            self.state
                .lock()
                .expect("mirror state")
                .rejected
                .insert(path.to_path_buf(), (modified_ms, size));
            return;
        }
        /*
          #1476. A transcript this daemon's own chat wrote is not listed, but the row tying the chat
          to it may still be missing; one CADRE's host started that nothing claims may belong to a
          chat an older daemon lost track of. Both are asked here, before the lock below, because
          both await the database — and the lock's re-checks then see whatever they changed.
        */
        if self.opts.manager.is_claimed(&loc.session_id) {
            self.opts
                .manager
                .attach_claimed(path, &loc, &self.opts.machine_id)
                .await;
        } else if loc.spawn_source == Some(cadre_protocol::generated::SessionSpawnSource::Cadre) {
            self.opts
                .manager
                .attach_orphan(path, &loc, created_ms, &self.opts.machine_id)
                .await;
        }
        {
            let mut state = self.state.lock().expect("mirror state");
            // Re-checked after the `await`, exactly as the TypeScript re-checks after `locate()`:
            // a watcher flush and the interval sweep can both reach the same new file.
            if state.tracked.contains_key(path) {
                return;
            }
            if self.opts.manager.is_claimed(&loc.session_id) {
                state.claimed_paths.insert(path.to_path_buf());
                return;
            }
            let seq = state.next_seq;
            state.next_seq += 1;
            let initial_status = if state.unavailable.contains(&loc.session_id) {
                MirrorStatus::Ended
            } else {
                self.initial_status(now, modified_ms)
            };
            state.tracked.insert(
                path.to_path_buf(),
                Tracked {
                    session_id: loc.session_id.clone(),
                    seq,
                    last_size: size,
                    last_activity_ms: now,
                    modified_ms,
                    created_ms,
                    seen_growth: false,
                    // Nothing has tailed this yet, so there is no progress to compare against.
                    tail_offset: None,
                    stall_strikes: 0,
                    // **Decided here, not left to the first sweep.** This was hardcoded
                    // `Running`, on the reasoning that `check_idle` would correct it within a
                    // `rescan`. It does — and on a warm daemon adopting one new transcript that
                    // is invisible. On a cold one it is the whole roster: a boot adopts every
                    // transcript on the machine at once, so every conversation the user has ever
                    // had is published as live and then walked back a sweep later.
                    //
                    // The same question `check_idle`'s `untouched` arm asks, asked at the one
                    // moment there is no previous answer to keep. `seen_growth` is false by
                    // construction here (nothing has been observed yet), so this is that arm with
                    // its first conjunct already discharged.
                    status: initial_status,
                    listed: false,
                    titled_size: None,
                    indexed_title: None,
                    cwd: loc.cwd.clone(),
                },
            );
        }
        if !self.make_room(now).await {
            return; // every listed mirror is more recent than this one
        }
        self.list(source, path, &loc);
    }

    /// Re-list a tracked mirror that had been dropped for the listed cap but is active again.
    async fn relist(&self, source: &MirrorSource<Tail>, path: &Path) {
        let Some(loc) = source.locate.locate(path).await else {
            return;
        };
        let Some(activity_ms) = self
            .state
            .lock()
            .expect("mirror state")
            .tracked
            .get(path)
            .map(|entry| entry.last_activity_ms)
        else {
            return;
        };
        if !self.make_room(activity_ms).await {
            return;
        }
        if let Some(entry) = self
            .state
            .lock()
            .expect("mirror state")
            .tracked
            .get_mut(path)
        {
            entry.status = MirrorStatus::Running;
        }
        self.list(source, path, &loc);
    }

    fn list(&self, source: &MirrorSource<Tail>, path: &Path, loc: &MirrorLocation) {
        let (modified_ms, created_ms, status) = {
            let mut state = self.state.lock().expect("mirror state");
            let Some(entry) = state.tracked.get_mut(path) else {
                return;
            };
            entry.listed = true;
            // A listing builds a **fresh** summary, which carries no title (see `discovered_summary`).
            // So the memo is cleared here rather than only on adoption: a mirror `make_room` unlisted
            // and `relist` brought back would otherwise keep the folder name for good, because the
            // entry still remembers having been titled while the row it was titled on is gone.
            entry.titled_size = None;
            (entry.modified_ms, entry.created_ms, entry.status)
        };

        // Deferred: the tailer is built on the first `session.attach`, never at discovery. This
        // closure *is* design D1 — it is the whole reason the 417 MB of §2.1 is not allocated
        // here.
        let adapter = Arc::clone(&source.adapter);
        let cwd = loc.cwd.clone();
        let transcript_path = path.to_path_buf();
        let poll = self.opts.tuning.poll;
        let backfill_bytes = self.opts.tuning.backfill_bytes;
        let factory: MirrorTailFactory<Tail> = Arc::new(move |start_offset| {
            let adapter = Arc::clone(&adapter);
            let options = MirrorStartOptions {
                cwd: cwd.clone(),
                transcript_path: transcript_path.clone(),
                poll,
                backfill_bytes,
                start_offset,
            };
            Box::pin(async move { adapter.start(options).await })
        });

        self.opts.manager.register_deferred_mirror(DeferredMirror {
            session_id: loc.session_id.clone(),
            machine_id: self.opts.machine_id.clone(),
            vendor: loc.vendor,
            cwd: loc.cwd.clone(),
            factory,
            resume_id: Some(loc.resume_id.clone()),
            // **The publishing decision, and the only place it is made.** A directory outside every
            // registered folder gets no binding, so `list_session_summaries_for` never returns it and
            // nothing about it crosses the relay. Local listing is unaffected — see
            // [`MirrorDiscoveryOptions::publish_scope`] for why that asymmetry is the whole point.
            binding_id: self.binding_for(&loc.cwd),
            modified_at: iso_8601(modified_ms),
            status,
            // Clamped to the mtime, because a creation time can legitimately be *later*: copying
            // or restoring a transcript stamps the new file with today's birth time while
            // preserving the old mtime, and Windows does this on every copy. Unclamped that would
            // reintroduce the impossible ordering it is here to remove, only inverted — a session
            // last written before it began. Whichever is earlier is a time the session provably
            // existed, which is the claim `startedAt` should make.
            started_at: created_ms.map(|created| iso_8601(created.min(modified_ms))),
            parent_session_id: loc.parent_session_id.clone(),
            parent_tool_call_id: loc.parent_tool_call_id.clone(),
            subagent_path: loc.subagent_path.clone(),
            spawn_source: loc.spawn_source.clone(),
            spawn_source_detail: loc.spawn_source_detail.clone(),
        });
    }

    /// Drop the least-recently-active listed mirror if the cap is full.
    ///
    /// Returns false when the incoming candidate is itself the least recently active, in which
    /// case it stays tracked-but-unlisted rather than displacing something newer.
    async fn make_room(&self, activity_ms: i64) -> bool {
        // No cap configured — the default — so there is nothing to make room for and nothing to
        // evict. Returned before the walk rather than as a `usize::MAX` comparison inside it,
        // because "there is no cap" and "the cap is very large" should not be the same code path:
        // the second still pays a scan of every tracked entry on every adoption, which over an
        // uncapped roster is quadratic in the size of the corpus.
        let Some(cap) = self.opts.tuning.max_listed_mirrors else {
            return true;
        };
        let victim = {
            let mut state = self.state.lock().expect("mirror state");
            let mut listed = 0usize;
            let mut victim: Option<(PathBuf, i64, u64, String)> = None;
            for (path, entry) in &state.tracked {
                if !entry.listed {
                    continue;
                }
                listed += 1;
                // `(last_activity_ms, seq)`, strictly less. The second component is what makes a
                // tie resolve to the first-adopted entry, which the TypeScript's insertion-ordered
                // `Map` plus a strict `<` gives for free. See [`Tracked::seq`].
                if victim.as_ref().is_none_or(|(_, best, best_seq, _)| {
                    (entry.last_activity_ms, entry.seq) < (*best, *best_seq)
                }) {
                    victim = Some((
                        path.clone(),
                        entry.last_activity_ms,
                        entry.seq,
                        entry.session_id.clone(),
                    ));
                }
            }
            if listed < cap {
                return true;
            }
            match victim {
                Some((path, last, _, session_id)) if last < activity_ms => {
                    if let Some(entry) = state.tracked.get_mut(&path) {
                        entry.listed = false;
                    }
                    session_id
                }
                _ => return false,
            }
        };
        self.opts.manager.drop_mirror(&victim).await;
        true
    }

    /// Install the watchers and the rescan interval, then do the initial discovery.
    ///
    /// Takes `Arc<Self>` because both the interval and the watcher flush outlive the call: in the
    /// TypeScript they are closures over `this`, and this is the same ownership expressed where a
    /// reader can see it.
    pub async fn start(self: &Arc<Self>) {
        let mut rescan = self.opts.tuning.rescan;
        let mut watchers = Vec::new();
        let roots: Vec<PathBuf> = self
            .opts
            .sources
            .iter()
            .flat_map(|source| source.roots.iter().cloned())
            .collect();
        for root in roots {
            let discovery = Arc::clone(self);
            let on_wakeup: Arc<dyn Fn(Wakeup) + Send + Sync> = Arc::new(move |wakeup| {
                match wakeup {
                    Wakeup::Sweep => discovery.pending_sweep.store(true, Ordering::SeqCst),
                    Wakeup::Path(path) => {
                        discovery
                            .pending
                            .lock()
                            .expect("mirror pending")
                            .insert(path);
                    }
                }
                discovery.wakeup.notify_one();
            });
            match RootWatcher::start(root.clone(), on_wakeup) {
                Ok(watcher) => watchers.push(watcher),
                Err(err) => {
                    // Unsupported platform/filesystem, or the root does not exist yet: lean on
                    // the sweep.
                    rescan = rescan.min(FALLBACK_RESCAN);
                    eprintln!(
                        "[cadred] recursive watch unavailable for {} ({err}); falling back to a \
                         {}ms rescan",
                        root.display(),
                        FALLBACK_RESCAN.as_millis()
                    );
                }
            }
        }

        let mut index_watchers = Vec::new();
        for source in &self.opts.sources {
            for watch in &source.index_watches {
                let discovery = Arc::clone(self);
                let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                    discovery.pending_titles.store(true, Ordering::SeqCst);
                    discovery.wakeup.notify_one();
                });
                // Absence of a desktop app's index directory must be silent (#998 §4).
                if let Ok(watcher) = IndexWatcher::start(
                    watch.root.clone(),
                    watch.recursive,
                    Arc::clone(&watch.matches),
                    on_change,
                ) {
                    index_watchers.push(watcher);
                }
            }
        }

        let interval = {
            let discovery = Arc::clone(self);
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(rescan);
                // `setInterval` does not fire immediately; `tokio::time::interval` does. Burning
                // the first tick is what makes the two equivalent — and it matters, because the
                // explicit initial `scan_once` below would otherwise race a tick-zero sweep.
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    discovery.scan_once().await;
                    discovery.opts.manager.refresh_liveness().await;
                    discovery.check_idle();
                }
            })
        };

        let flusher = {
            let discovery = Arc::clone(self);
            tokio::spawn(async move {
                loop {
                    discovery.wakeup.notified().await;
                    loop {
                        tokio::time::sleep(WATCH_DEBOUNCE).await;
                        if discovery.flush_pending().await {
                            break;
                        }
                        // A sweep in flight covers these paths, but it may already have passed
                        // them: keep them queued and retry once it finishes.
                    }
                }
            })
        };

        *self.running.lock().expect("mirror running") = Some(Running {
            _watchers: watchers,
            _index_watchers: index_watchers,
            tasks: vec![interval, flusher],
        });

        // Initial discovery, in two parts.
        //
        // The awaited part is the most recently modified `initial_adopt` transcripts, which is what
        // makes the roster useful the instant the daemon is: those are the conversations somebody is
        // about to look for. Everything older is hydrated by the task below, so a machine with years
        // of history costs a boot proportional to the slice rather than to the archive. Before this
        // split -- with the freshness window removed and nothing in its place -- a cold sweep over
        // 2,507 transcripts held boot for 28 seconds.
        let swept = self.adopt_recent(self.opts.tuning.initial_adopt).await;
        // **Before the first scan publishes anything.** A probe that has never been read reports no
        // occupants, and no occupants is `dead` — so without this every conversation discovered in
        // the first sweep would be published as awakenable while its process is running, which is
        // exactly the second-writer hazard the model is meant to make visible.
        self.opts.manager.refresh_liveness().await;
        // The hydrate is **unconditional**, and that is issue #436's doing. `Some(0)` still means
        // "everything is already adopted" -- but nothing has been *titled*, because
        // `adopt_recent` deliberately reads no transcript bodies, so a machine with fewer
        // conversations than `initial_adopt` would have skipped this branch and kept the folder name
        // on every row for ever. `None` -- a watcher flush held the guard, so the initial pass never
        // ran -- still hydrates, and more urgently than the ordinary case.
        let discovery = Arc::clone(self);
        let everything_adopted = swept == Some(0);
        let hydrate = tokio::spawn(async move {
            if everything_adopted {
                // Titles only: there is provably nothing left to adopt, and a full sweep would be a
                // second `readdir` over every root to establish that again.
                discovery.derive_titles().await;
                return;
            }
            // The remainder, off the boot path. It is one `scan_once` rather than a paging loop
            // because a sweep already visits every candidate and now does so newest-first: the
            // recent slice is a re-`stat` and no read, and the rest adopts in the order a reader
            // would want it. Every `locate` and every `title` inside it is an `.await` on a file
            // read, so this task yields continuously and the daemon serves throughout.
            discovery.scan_once().await;
            discovery.opts.manager.refresh_liveness().await;
        });
        // Tracked like the interval and the flusher, so `stop` aborts it. A hydrate still running
        // when the daemon shuts down would otherwise keep reading the disk.
        if let Some(running) = self.running.lock().expect("mirror running").as_mut() {
            running.tasks.push(hydrate);
        }
    }

    /// Returns false when a scan was in flight, meaning the caller should retry.
    async fn flush_pending(&self) -> bool {
        if self.scanning.load(Ordering::SeqCst) {
            return false;
        }
        if self.pending_sweep.swap(false, Ordering::SeqCst) {
            self.pending.lock().expect("mirror pending").clear();
            self.pending_titles.store(false, Ordering::SeqCst);
            self.scan_once().await;
            return true;
        }
        let paths: Vec<PathBuf> = self
            .pending
            .lock()
            .expect("mirror pending")
            .drain()
            .collect();
        let refresh_titles = self.pending_titles.swap(false, Ordering::SeqCst);
        if !paths.is_empty() {
            self.scan_paths(paths).await;
        }
        if refresh_titles {
            for source in &self.opts.sources {
                if self.opts.manager.vendor_enabled(source.vendor) {
                    source.locate.invalidate_index_cache().await;
                }
            }
            self.derive_titles().await;
        }
        true
    }

    pub fn stop(&self) {
        if let Some(running) = self.running.lock().expect("mirror running").take() {
            for task in running.tasks {
                task.abort();
            }
            // `running._watchers` drops here, which is `watcher.close()`.
        }
    }

    /// How many transcript paths are tracked. The TypeScript's tests reach into the private
    /// `tracked` map to prove discovery short-circuited *before* tracking rather than relying on
    /// manager dedup; this is that assertion's supported form.
    #[must_use]
    pub fn tracked_len(&self) -> usize {
        self.state.lock().expect("mirror state").tracked.len()
    }

    /// Every transcript this daemon tracks, as a snapshot.
    ///
    /// A snapshot rather than a guard or an iterator: the caller is about to spend seconds reading
    /// those files, and the mirror's lock must not be held across a scan — the module's own rule is
    /// that it is never held across an `await`, and this would be worse than an await.
    ///
    /// A path whose source root this build cannot name is skipped rather than guessed at. That
    /// cannot happen while the roots are disjoint and every tracked path came from one of them, but
    /// guessing a vendor picks the wrong normalizer, and a wrongly-normalized transcript is a
    /// silently empty search rather than a visible error.
    #[must_use]
    pub fn tracked_transcripts(&self) -> Vec<TrackedTranscript> {
        let entries: Vec<(PathBuf, String, i64, bool)> = {
            let state = self.state.lock().expect("mirror state");
            state
                .tracked
                .iter()
                .map(|(path, entry)| {
                    (
                        path.clone(),
                        entry.session_id.clone(),
                        entry.modified_ms,
                        entry.listed,
                    )
                })
                .collect()
        };
        entries
            .into_iter()
            .filter_map(|(path, session_id, modified_ms, listed)| {
                let vendor = self.source_for(&path)?.vendor;
                if !self.opts.manager.vendor_enabled(vendor) {
                    return None;
                }
                Some(TrackedTranscript {
                    path,
                    session_id,
                    vendor,
                    modified_ms,
                    listed,
                })
            })
            .collect()
    }
}

impl<Tail> Drop for MirrorDiscovery<Tail> {
    fn drop(&mut self) {
        if let Some(running) = self.running.get_mut().expect("mirror running").take() {
            for task in running.tasks {
                task.abort();
            }
        }
    }
}

/// RAII form of `this.scanning = true; try { … } finally { this.scanning = false; }`.
///
/// A `finally` is easy to write and easy to forget; a guard cannot be forgotten, and an early
/// `return` (of which `visit` has several) cannot leave the flag stuck true.
struct ScanGuard<'a>(&'a AtomicBool);

impl<'a> ScanGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self(flag))
    }
}

impl Drop for ScanGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Clone, Copy)]
struct StatInfo {
    size: u64,
    modified_ms: i64,
    /// When the transcript was created, where the filesystem will say — which for a file one
    /// vendor process opens once and appends to is when the *session* began.
    ///
    /// `Option` because not every platform and filesystem records it: Windows always does, ext4
    /// and btrfs do, and older kernels or exotic mounts return `Unsupported`. Nothing may depend
    /// on it being present.
    created_ms: Option<i64>,
}

async fn safe_stat(path: &Path) -> Option<StatInfo> {
    stat_info(&tokio::fs::metadata(path).await.ok()?)
}

/// The shared reading of a `Metadata`, so the async and blocking stats cannot drift apart.
fn stat_info(meta: &std::fs::Metadata) -> Option<StatInfo> {
    Some(StatInfo {
        size: meta.len(),
        modified_ms: system_time_ms(meta.modified().ok()?),
        created_ms: meta.created().ok().map(system_time_ms),
    })
}

/// How many blocking shards [`stat_all`] splits a large batch across.
///
/// Sixteen because that is where the measurement stopped improving: over this machine's 2,415-file
/// corpus, the sequential loop takes 79 ms, `buffer_unordered(32)` over `tokio::fs` takes 12 ms, and
/// sixteen blocking shards take 5 ms. The gap between the last two is the point — `tokio::fs` *is*
/// `std::fs` dispatched to the blocking pool, so going through it pays one hop per file to buy
/// nothing. See `mirror::measure`, which reproduces those numbers.
const STAT_SHARDS: usize = 16;

/// Below this, a batch is stat'ed in place: the dispatch costs more than the concurrency returns,
/// and every test corpus in this crate is smaller than one shard.
const STAT_SHARD_FLOOR: usize = 64;

/// `stat` every path, concurrently, **preserving the input order**.
///
/// Order is preserved rather than merely re-established: the shards are contiguous slices and their
/// results are appended in shard order, so the output is exactly what the sequential loop produced.
/// `sweep` re-sorts by mtime immediately afterwards and would not notice either way — but `scan_paths`
/// shares this helper and has no such sort, so the cheap guarantee is the one worth making.
///
/// A path that cannot be stat'ed is dropped, as the sequential loop dropped it: a file that vanished
/// between the walk and the `stat` is simply not there.
async fn stat_all(paths: Vec<PathBuf>) -> Vec<(PathBuf, StatInfo)> {
    if paths.len() < STAT_SHARD_FLOOR {
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            if let Some(info) = safe_stat(&path).await {
                out.push((path, info));
            }
        }
        return out;
    }
    let per = paths.len().div_ceil(STAT_SHARDS).max(1);
    let mut handles = Vec::with_capacity(STAT_SHARDS);
    for chunk in paths.chunks(per) {
        let chunk: Vec<PathBuf> = chunk.to_vec();
        handles.push(tokio::task::spawn_blocking(move || {
            chunk
                .into_iter()
                .filter_map(|path| {
                    let info = std::fs::metadata(&path).ok().as_ref().and_then(stat_info)?;
                    Some((path, info))
                })
                .collect::<Vec<_>>()
        }));
    }
    collect_shards(handles, per).await
}

/// Join the shards, in order, keeping what finished and reporting what did not.
///
/// Split out of [`stat_all`] so the failure branch below is reachable from a test: nothing in the
/// closure `stat_all` spawns can panic, so a test that went through it could only ever exercise the
/// success path.
async fn collect_shards(
    handles: Vec<tokio::task::JoinHandle<Vec<(PathBuf, StatInfo)>>>,
    per: usize,
) -> Vec<(PathBuf, StatInfo)> {
    let mut out = Vec::new();
    for handle in handles {
        match handle.await {
            Ok(mut part) => out.append(&mut part),
            /*
              A shard that panicked or was cancelled loses its slice and no more.

              **It cannot cause a wrong retirement**, which is the failure that would matter:
              `sweep` inserts every walked path into `seen` *before* calling this, and `seen` is
              retirement's only input — so the paths in a lost shard are still known to exist. What
              is lost is one pass of refreshing and adopting them, which the next sweep redoes 15
              seconds later.

              Reported rather than swallowed because it is otherwise invisible: the sweep would
              still call itself complete and simply do less. Nothing in the closure above can
              panic today — `std::fs::metadata(...).ok()` and `stat_info`'s `?` have no unwrap
              between them — so this line is a tripwire for a future edit that introduces one.
              (Raised by an independent review.)
            */
            Err(err) => eprintln!("[cadred] a mirror stat shard did not finish ({err}); {} paths go unrefreshed this pass", per),
        }
    }
    out
}

/// The scratch-directory prefixes of CADRE's internal one-turn vendor runs: the provider probe
/// (`cadred::provider_probe`) and prompt enhancement (`cadred::prompt_enhance`, #1001). Both run
/// with vendor persistence off, so a transcript should never exist; this is the safety net for an
/// older daemon, or a vendor build that ignores the flag.
pub const INTERNAL_SCRATCH_PREFIXES: [&str; 2] = ["cadre-probe-", "cadre-enhance-"];

/// Internal one-turn runs use a tempfile directory with one of [`INTERNAL_SCRATCH_PREFIXES`] and
/// six random characters. Match only immediate children of this machine's temp root, so a
/// similarly named user project elsewhere remains visible. Canonicalize the parent because macOS
/// vendors record `/private/var` while `temp_dir()` may use `/var`. The scratch directory itself has
/// already been removed. Old probes from a different custom temp root are deliberately left alone.
fn is_provider_probe_cwd(cwd: &str) -> bool {
    let path = Path::new(cwd);
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let Some(suffix) = INTERNAL_SCRATCH_PREFIXES
        .iter()
        .find_map(|prefix| name.strip_prefix(prefix))
    else {
        return false;
    };
    if suffix.len() != 6 || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    let Some(parent) = path.parent() else {
        return false;
    };
    let temp = std::env::temp_dir();
    parent == temp
        || match (parent.canonicalize(), temp.canonicalize()) {
            (Ok(parent), Ok(temp)) => parent == temp,
            _ => false,
        }
}

/// A `SystemTime` as whole milliseconds since the epoch.
///
/// **Truncating, where Node's `stat().mtimeMs` is a float with sub-millisecond precision.** Two
/// writes inside one millisecond are therefore `>` on the TypeScript side and `==` here, so the
/// TypeScript emits a `markModified` that this does not. The value that reaches the wire is
/// [`iso_8601`], which is millisecond-resolution on both sides -- so the suppressed call would
/// have carried a byte-identical `modifiedAt`, and no client can tell. Recorded because it is a
/// real difference; not chased, because chasing it means carrying float timestamps in order to
/// emit a duplicate.
fn system_time_ms(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(delta) => i64::try_from(delta.as_millis()).unwrap_or(i64::MAX),
        // Before 1970. `Date.prototype.getTime()` would return a negative number here, and so
        // does this; a transcript with a pre-epoch mtime is stale under any freshness window.
        Err(err) => -i64::try_from(err.duration().as_millis()).unwrap_or(i64::MAX),
    }
}

fn now_ms() -> i64 {
    system_time_ms(SystemTime::now())
}

/// Is a transcript with this mtime outside the configured freshness window?
///
/// **`None` is not "zero" — it is "no window", and it is the shipped default.** Written as a free
/// function rather than a method so the two callers (adoption, and pruning the refusal memo) cannot
/// drift: they disagreed once already, which is how the memo came to be bounded by a window that
/// adoption no longer consults.
fn stale(freshness: Option<Duration>, modified_ms: i64, now: i64) -> bool {
    let Some(freshness) = freshness else {
        return false;
    };
    now - modified_ms > i64::try_from(freshness.as_millis()).unwrap_or(i64::MAX)
}

/// `new Date(ms).toISOString()` — always UTC, always three fractional digits, always `Z`.
///
/// The summary's `modifiedAt` is compared for equality against timestamps the TypeScript
/// produced, so the format is part of the contract rather than a rendering choice.
fn iso_8601(ms: i64) -> String {
    let at = crate::timestamps::from_epoch_millis(ms).unwrap_or(time::UtcDateTime::UNIX_EPOCH);
    crate::timestamps::format_utc_millis(at)
}
