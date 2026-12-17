//! `session.search`, wired — target enumeration, authorization, and both dispatch surfaces.
//!
//! The engine itself is [`kax_adapter::search`] and knows nothing about a daemon: hand it a list
//! of transcript files and a compiled query and it scans them. Everything that engine cannot know
//! lives here, because only a composition root does.
//!
//! # Where the targets come from, and why in this order
//!
//! Three sources, consulted cheapest-first:
//!
//! 1. **The mirror's index** ([`MirrorIndex`]). Discovery already maps transcript path →
//!    session id → mtime for every human-started session, and it keeps that map fresh for its own
//!    reasons. Borrowing it is what keeps this design out of quadratic time.
//! 2. **`LocateTranscript`, for the sessions step 1 missed** — the ones KAX spawned, which
//!    discovery deliberately excludes (a spawned transcript's path goes to `claimed_paths`, never
//!    to `tracked`, so the daemon does not adopt its own conversation as a second session). Each
//!    call walks a whole vendor root, so the calls are **capped** and the overflow is reported
//!    rather than dropped silently.
//! 3. **Live replay rings**, and *only* for sessions with no file from either step above.
//!
//! ## Why the rings are last and narrow
//!
//! It is tempting to search every live session's ring for freshness. Two facts say not to.
//!
//! A ring event's `ts` is **the daemon's clock at the moment it emitted the event**, and for a
//! *mirrored* session that is the moment the tailer read the line — not when the message was sent
//! (`kax_daemon::state`'s `on_emitted`, issue #206). Date-filtering a week-old transcript's
//! replay would file every message under today. And for a session whose transcript *is* on the
//! target list, the ring is the same content a second time under a different clock, so the two
//! copies cannot even be deduplicated: there is no shared key.
//!
//! Restricting the rings to sessions with no locatable file removes both problems at once. Such a
//! session is by construction new — the vendor has not written its file yet — so its ring
//! timestamps are honest, and there is nothing for it to duplicate. What remains uncovered is the
//! sub-second gap between a vendor writing a line and its file existing, which is not worth a
//! wrong date.
//!
//! # Authorization is machine-level, and that is not a shortcut
//!
//! A reader might expect a per-session check — `State::effective_role(session_id, user_id)` — and
//! this deliberately does not do that. Two reasons, both structural:
//!
//! - `effective_role` **cannot deny a read**. It falls back through the per-session grant to the
//!   machine default to `Collaborator`, and its most restrictive answer is `Observer`, which reads.
//!   So a per-session loop would be a filter that filters nothing.
//! - The key model already decided the audience. `kax_forwarder`'s `admit_sharee` publishes a
//!   machine grant **and a session grant for every session the machine owns** to any new machine
//!   sharee, and `role.grant` publishes no key at all — so there is no principal that holds one
//!   session's key and not the rest. A reply sealed under the machine key, which is what a reply
//!   carrying no top-level `sessionId` is, is therefore readable by exactly the set that already
//!   holds every session key.
//!
//! So the gate is [`crate::projects::machine_role_resolver`]: loopback is this machine's owner,
//! and a relay principal needs a machine-level role. Reused rather than re-derived, so the two
//! surfaces cannot drift apart on who may read.
//!
//! # Both dispatch paths, because a missed one is silent
//!
//! `SessionManager::handle` ends in a catch-all `_ => {}`. An unwired command is not an error the
//! client can see — it is a request that is never answered, which the client reports as the machine
//! timing out. So `session.search` is routed twice, from [`RelaySearchHost`] on the relay chain and
//! from `DaemonHost` on the local socket, and both routes call the same [`SearchService`].

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, RwLock};

use kax_adapter::search::{
    order_targets, search_transcripts_from, HitOrigin, SearchBudget, SearchOutcome, SearchQuery,
    SearchTarget,
};
use kax_daemon::archive::LocateTranscript;
use kax_daemon::manager::SearchRosterEntry;
use kax_daemon::SessionManager;
use kax_daemon_support::mirror::TrackedTranscript;
use kax_forwarder::host::{BoxFuture, ForwarderHost};
use kax_forwarder::Caller;
use kax_protocol::generated::{ClientCommand, DaemonEvent, SessionSearchCmd, SessionSearchResult};
use kax_transport::{EventHandler, Subscription};

use crate::projects::{machine_role_resolver, ProjectRoleResolver};

/// How many `LocateTranscript::locate` calls one search may make.
///
/// Each one walks a vendor root, so this is the bound that keeps a machine with a large spawned
/// history from turning one search into a directory crawl per session. Sessions past the cap are
/// **reported** — the reply's `truncated` is set — because a silently short target list is a search
/// that says "no results" about history it never opened.
const MAX_LOCATE_CALLS: usize = 64;

/* ------------------------------------------------------------------ *
 * The mirror index cell
 * ------------------------------------------------------------------ */

/// Everything the mirror currently tracks. Cheap to call: discovery keeps the map, this copies it.
pub type TranscriptIndex = Arc<dyn Fn() -> Vec<TrackedTranscript> + Send + Sync>;

/// The transcript index, published after the fact.
///
/// A cell rather than a constructor argument because of the order `start_daemon` is obliged to run
/// in: the host is built before the transport server starts before mirror discovery is created, and
/// discovery must be last because it registers sessions with a manager that has to be able to
/// answer for them already. So the thing that holds the index does not exist when the thing that
/// needs it is built, and the alternative to a cell is reordering a startup sequence whose order is
/// load-bearing.
///
/// Modelled on `DefaultBinding` for the same reason and to the same shape. Unset reads as "no
/// tracked transcripts", which is also the honest answer when the daemon runs `--no-mirror`.
///
/// A closure rather than the discovery handle, so this module does not name
/// `MirrorDiscovery<crate::mirror::Tail>` and its tests can publish a list literal.
#[derive(Default)]
pub struct MirrorIndex(RwLock<Option<TranscriptIndex>>);

impl std::fmt::Debug for MirrorIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let published = self.0.read().is_ok_and(|slot| slot.is_some());
        f.debug_struct("MirrorIndex")
            .field("published", &published)
            .finish()
    }
}

impl MirrorIndex {
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Publish the index. Idempotent by overwrite; discovery is created once per process.
    pub fn set(&self, index: TranscriptIndex) {
        if let Ok(mut slot) = self.0.write() {
            *slot = Some(index);
        }
    }

    /// The tracked transcripts, or none when no index was ever published.
    ///
    /// A poisoned lock also answers "none" rather than panicking: a search is a read-only
    /// convenience, and taking a daemon down over one is a worse outcome than a search that finds
    /// less than it could.
    #[must_use]
    pub fn transcripts(&self) -> Vec<TrackedTranscript> {
        let index = self.0.read().ok().and_then(|slot| slot.clone());
        index.map(|index| index()).unwrap_or_default()
    }
}

/* ------------------------------------------------------------------ *
 * The service
 * ------------------------------------------------------------------ */

/// Answers one `session.search`. Shared by both dispatch surfaces and by every binding.
///
/// It holds no machine id: the reply echoes `cmd.machine_id`, exactly as the `fs.*` replies do. That
/// is what lets one instance serve every relay binding, so `binding_host` needs no per-binding
/// construction and the local socket answers from the same object.
///
/// # The echo, and where it stops
///
/// Two different fields carry a machine id and only one of them is an echo:
///
/// - **`SessionSearchResult.machine_id`** is envelope, alongside `request_id`. Echoing the request is
///   what correlation *means*, and it is right.
/// - **`SessionSearchHit.machineId`** is data. A client uses it to decide which machine to attach to
///   or open a session on, so it has to be self-describing. It **is not echoed** (#517): every hit is
///   stamped with the id of the surface answering, passed to [`SearchService::search`]. A caller that
///   sends a stale or wrong id used to get hits labelled with it and then routed to a machine that
///   does not hold them.
///
/// # Why the id comes from the caller of this service rather than from the service
///
/// Because **a daemon does not have one machine id.** `BindingUplinks` warns in so many words that
/// two bindings covering one relay make "this box appear on that relay as two machines", and
/// `daemon.rs`'s `stamped_machine_id` is `bindings.first()` — a *choice* among them, made so
/// `daemon.info` has something to report. Storing one on this shared service would pick that choice
/// for every binding and be wrong for all but the first.
///
/// So the id belongs to the *surface*: [`RelaySearchHost`] holds its binding's, which is exact, and
/// `DaemonHost` holds `stamped_machine_id` for the local socket, which is that same arbitrary
/// first-binding choice — correct there for a reason that does not need it to be canonical, since a
/// local caller is talking to this daemon over its own socket and any id this daemon answers to is a
/// true label. The service stays shared, which is the property the note above is protecting: what a
/// binding needs is its own *host*, not its own `SearchService` or mirror index.
///
/// `history.rs` and `host.rs` still echo, and correctly: their machine ids are envelope fields with
/// no per-datum counterpart. A `SessionHistoryResult` carries one id for one reply to one command,
/// which is exactly the thing correlation means.
pub struct SearchService {
    manager: SessionManager,
    locate: Arc<dyn LocateTranscript>,
    index: Arc<MirrorIndex>,
    budget: SearchBudget,
    locate_cap: usize,
    now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl std::fmt::Debug for SearchService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchService")
            .field("budget", &self.budget)
            .finish_non_exhaustive()
    }
}

impl SearchService {
    #[must_use]
    pub fn new(
        manager: SessionManager,
        locate: Arc<dyn LocateTranscript>,
        index: Arc<MirrorIndex>,
    ) -> Arc<Self> {
        Arc::new(Self::unshared(manager, locate, index))
    }

    /// The same thing unwrapped, so the tuning methods below can chain before it is shared.
    #[must_use]
    pub fn unshared(
        manager: SessionManager,
        locate: Arc<dyn LocateTranscript>,
        index: Arc<MirrorIndex>,
    ) -> Self {
        Self {
            budget: SearchBudget::default(),
            index,
            locate,
            locate_cap: MAX_LOCATE_CALLS,
            manager,
            now_ms: Arc::new(kax_daemon_support::timestamps::now_ms),
        }
    }

    /// Override [`MAX_LOCATE_CALLS`]. For tests: the shipped cap is sixty-four, and a fixture with
    /// sixty-five sessions in it would prove the same thing far more slowly.
    #[must_use]
    pub fn with_locate_cap(mut self, cap: usize) -> Self {
        self.locate_cap = cap;
        self
    }

    /// Override the ceilings and the clock. For tests; production takes the defaults.
    #[must_use]
    pub fn with_budget(
        mut self,
        budget: SearchBudget,
        now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Self {
        self.budget = budget;
        self.now_ms = now_ms;
        self
    }

    /// Run one search to completion.
    ///
    /// The budget's deadline covers the **file sweep** only: it starts inside
    /// `search_transcripts_from`, so the target walk above it — up to `locate_cap` vendor-root
    /// lookups — and the ring matching are outside it. Both are bounded by their own counts rather
    /// than by a clock, which is the honest arrangement for work that has to finish before there is
    /// a list to time-box, and it is why those two caps exist at all. A caller measuring end-to-end
    /// latency should expect the lookups on top of the three seconds.
    /// `answering` is **this machine's own id on the surface the reply leaves by** — the binding's
    /// for a relay caller, the daemon's stamped one for the local socket. It is stamped on every
    /// hit; see the struct's own note on why the *envelope* still echoes `cmd.machine_id` and this
    /// does not.
    pub async fn search(&self, cmd: &SessionSearchCmd, answering: &str) -> SessionSearchResult {
        self.search_within(cmd, answering, None).await
    }

    /// [`Self::search`], limited to the sessions in `scope` when there is one (#203).
    ///
    /// A relay binding is one account's enrolment of this machine, and its callers may read only
    /// what that binding owns -- the set its `session.list` answers with. Without the scope a search
    /// over account B's binding swept every transcript on the machine, account A's and every unbound
    /// mirror's included, and returned their text.
    ///
    /// Applied twice, and both matter. The **roster** is cut before the target walk, so the lookup
    /// cap is not spent on sessions the caller may not read, and the ring matching never sees them.
    /// The **targets** are cut after it, because the mirror index contributes transcripts by its own
    /// enumeration -- including ones whose session is not registered yet, which no binding owns and
    /// which are therefore dropped: fail closed.
    pub async fn search_within(
        &self,
        cmd: &SessionSearchCmd,
        answering: &str,
        scope: Option<&HashSet<String>>,
    ) -> SessionSearchResult {
        let now_ms = (self.now_ms)();
        let mut roster = self.manager.search_roster();
        if let Some(scope) = scope {
            roster.retain(|entry| scope.contains(&entry.session_id));
        }
        let (mut targets, missed) = self.targets(cmd, &roster, answering).await;
        if let Some(scope) = scope {
            targets.retain(|target| scope.contains(&target.session_id));
        }

        // The rings *before* the file scan, and handed in as a seed rather than merged afterwards:
        // `SearchOutcome`'s ranking and its `limit` cap run once, over everything. A merge after the
        // fact would let the file hits fill a full page and crowd out a message sent a second ago.
        //
        // First page only. A ring hit has no position in the scan order, so the cursor cannot say
        // "past it" — recomputing the rings for page two would hand back the same live messages
        // again on every page, and the newest-first ranking would put them at the top each time.
        // Page one carries them; later pages are the file sweep alone.
        let mut covered: HashSet<String> = targets.iter().map(|t| t.session_id.clone()).collect();
        // An excluded session counts as covered, so the rings do not bring back what the file scan
        // was told to leave out (#977).
        covered.extend(excluded_automated(cmd, &roster));
        let mut seed = if cmd.cursor.is_none() {
            self.ring_hits(cmd, &roster, &covered, now_ms, answering)
        } else {
            SearchOutcome::default()
        };
        seed.truncated |= missed;

        let cmd_owned = cmd.clone();
        let budget = self.budget;
        let outcome = tokio::task::spawn_blocking(move || {
            search_transcripts_from(seed, &targets, &cmd_owned, &budget, now_ms)
        })
        .await
        .unwrap_or_else(|err| {
            // `truncated`, not a bare default: an empty *complete* answer tells the client there is
            // nothing in the history to find, which is a lie about a scan that died. There is no
            // test behind this line — `search_transcripts_from` has no panicking path to induce
            // without a fault-injection hook the engine does not otherwise need — so it is
            // defence in depth, and the honest shape is the cheap half of it.
            eprintln!("[kax] the search scan panicked: {err}");
            SearchOutcome {
                truncated: true,
                ..SearchOutcome::default()
            }
        });

        outcome.into_result(cmd.request_id.clone(), cmd.machine_id.clone())
    }

    /// Build the ordered target list, and say whether anything was left out of it.
    async fn targets(
        &self,
        cmd: &SessionSearchCmd,
        roster: &[SearchRosterEntry],
        machine_id: &str,
    ) -> (Vec<SearchTarget>, bool) {
        let by_id: HashMap<&str, &SearchRosterEntry> = roster
            .iter()
            .map(|entry| (entry.session_id.as_str(), entry))
            .collect();

        let mut targets = Vec::new();
        // Seeded with what the caller asked to leave out (#977), so neither pass below adds it.
        let mut seen: HashSet<String> = excluded_automated(cmd, roster);

        // (1) Discovery tracks files independently of project registration. Where folders
        // scope the roster, the index may supply a path but never confer visibility.
        let scoped = self.manager.requires_registered_folders();
        for tracked in self.index.transcripts() {
            let entry = by_id.get(tracked.session_id.as_str()).copied();
            if scoped && entry.is_none() {
                continue;
            }
            if !seen.insert(tracked.session_id.clone()) {
                continue;
            }
            targets.push(SearchTarget {
                cwd: entry.map(|e| e.cwd.clone()),
                machine_id: machine_id.to_owned(),
                modified_ms: tracked.modified_ms,
                path: tracked.path,
                session_id: tracked.session_id,
                session_name: entry.map(|e| e.name.clone()),
                /*
                  **The owning root wins over the roster, which is the reverse of what this was.**

                  `target.vendor` is not a label on the reply — it *selects the normalizer*
                  (`search_transcripts`' match on `target.vendor` picks
                  `normalize_claude_transcript_record` or `normalize_codex_rollout`), so getting it
                  wrong does not mislabel a hit, it hands a Codex rollout to the Claude reader and
                  every line fails to normalize. The result is a session that is searched, counted in
                  `scannedSessions`, charged to `scannedBytes`, and returns nothing — a silently empty
                  search over a file full of matches.

                  `TrackedTranscript::vendor` comes "from the disjoint source root that owns the path"
                  (its own doc), which is the only one of the two that answers the question being
                  asked: what format is the file on disk. The roster's `vendor` is what the *session*
                  was registered as, and the two can disagree — a take-over, a re-registration, or a
                  transcript the vendor moved. Preferring the roster meant preferring the field that
                  cannot know.

                  The other target path below is unaffected: it asked `locate` for a specific vendor's
                  root, so there the two agree by construction.
                */
                vendor: tracked.vendor,
            });
        }

        // (2) Whatever the index missed, resolved one vendor-root walk at a time — hence the cap.
        //
        // `in:<session>` is applied *here* rather than left to the engine's own session filter,
        // because the cap is spent before the engine ever sees the list: without this, a search
        // naming one session could spend all sixty-four lookups on sessions the caller did not ask
        // about and then report the one they did as unscanned. Filtering first makes the cap bind
        // on a browse-everything search, which is what it was for.
        let wanted: Option<HashSet<&str>> = cmd
            .session_ids
            .as_ref()
            .map(|ids| ids.iter().map(String::as_str).collect());
        let mut locates = 0usize;
        let mut over_cap = 0usize;
        for entry in roster {
            if seen.contains(&entry.session_id) {
                continue;
            }
            if wanted
                .as_ref()
                .is_some_and(|wanted| !wanted.contains(entry.session_id.as_str()))
            {
                continue;
            }
            if locates >= self.locate_cap {
                over_cap += 1;
                continue;
            }
            locates += 1;
            let Some(path) = self
                .locate
                .locate(
                    entry.vendor,
                    &entry.session_id,
                    entry.vendor_session_id.as_deref(),
                )
                .await
            else {
                continue;
            };
            // The mtime is what orders and date-filters the whole list, so a file whose metadata
            // cannot be read is admitted with `0` rather than dropped: unordered-but-searched beats
            // absent, and `SearchQuery::may_contain` only ever *keeps* an implausibly old target.
            let modified_ms = file_modified_ms(&path);
            seen.insert(entry.session_id.clone());
            targets.push(SearchTarget {
                cwd: Some(entry.cwd.clone()),
                machine_id: machine_id.to_owned(),
                modified_ms,
                path,
                session_id: entry.session_id.clone(),
                session_name: Some(entry.name.clone()),
                vendor: entry.vendor,
            });
        }

        if over_cap > 0 {
            let cap = self.locate_cap;
            eprintln!(
                "[kax] search: {over_cap} sessions past the {cap}-lookup cap were \
                 not scanned"
            );
        }
        // The cursor is a pair of indices into *this* order, so the caller must sort the same list
        // the engine walks. See `order_targets`.
        order_targets(&mut targets);
        (targets, over_cap > 0)
    }

    /// Match the replay rings of live sessions that have no file on the target list.
    ///
    /// Runs on this task rather than in `spawn_blocking` because it needs the manager, and it is
    /// bounded by design: `covered` normally holds every live session, so the usual cost is one
    /// lock acquisition and no matching at all.
    ///
    /// The manager's state lock is held for the whole walk, which is worth naming because it is the
    /// one place a search touches a lock the rest of the daemon contends for. The worst case is a
    /// machine whose live sessions have no transcript on disk at all — a vendor that has not
    /// flushed yet — where the cost is every ring's buffered events matched under the lock. Rings
    /// are capped (`SESSION_RING_CAPACITY` events each) and the hit count is capped again below, so
    /// the bound is a few thousand cheap substring tests rather than anything unbounded.
    ///
    /// **What splitting it into a copy-then-match pass would and would not save.** This comment used
    /// to say such a split would "trade that for cloning every buffered event" — which was wrong, and
    /// wrong in the flattering direction: the loop below already does
    /// `event.event.data.clone()` for **every event it reaches**, matched or not, because
    /// `NormalizedEvent::new` takes the payload by value. The cloning is paid either way. What a copy
    /// pass would actually save is only the *lock hold*. Nor would it cost a second clone of the
    /// payload — the copy taken under the lock can be **moved** into `NormalizedEvent::new`
    /// afterwards, since that takes it by value — so the real cost is the intermediate `Vec` and its
    /// allocation, which is smaller again. That is a much narrower trade than the original comment
    /// claimed, and it is recorded as it is rather than dressed up: the lock is held because the walk
    /// is short and bounded, and the honest reason to revisit it would be contention someone measured.
    /// (Both corrections raised by independent review passes.)
    fn ring_hits(
        &self,
        cmd: &SessionSearchCmd,
        roster: &[SearchRosterEntry],
        covered: &HashSet<String>,
        now_ms: i64,
        answering: &str,
    ) -> SearchOutcome {
        let query = SearchQuery::compile(cmd, now_ms);
        let wanted: Option<HashSet<&str>> = cmd
            .session_ids
            .as_ref()
            .map(|ids| ids.iter().map(String::as_str).collect());
        let by_id: HashMap<&str, &SearchRosterEntry> = roster
            .iter()
            .map(|entry| (entry.session_id.as_str(), entry))
            .collect();

        /*
          **`limit - 1`, not `limit * 8`** — and the old factor did not merely waste memory, it made
          file hits *unreachable*.

          The arithmetic. The seed is handed to `search_transcripts_from`, which stops a target's scan
          the moment `out.hits.len() >= limit` and then ranks and cuts to `limit` in `finish`. Write
          the seed size `S`:

          - `S >= limit` — the file scan's **first** push already overshoots, so it stops there, the
            cursor advances *past* that hit, and `finish` sorts `S + 1` hits down to `limit`. If the
            file hit is the one dropped, it has been consumed by the cursor and omitted from the page:
            no later request can reach it. `truncated` is set, so it is not silent — but "we could not
            show you everything" is a poor substitute for a result that no longer exists anywhere.
          - `S <= limit - 1` — the scan pushes exactly `limit - S` hits and stops at the limit, so
            `finish` sees exactly `limit` and truncates **nothing**. Every consumed hit is on the page.

          So the cap is `limit - 1`: the largest seed for which the overshoot is unreachable. With
          `limit * 8` the first case was the normal one, and it is reachable whenever several live
          sessions have no locatable transcript — a just-spawned session, or any Gemini session, both
          of which land in the ring pass by construction.

          `max(1)` because a cap of zero would make a live message unfindable altogether, which is the
          worse failure: the rings exist precisely for the session whose file the vendor has not
          written yet. That leaves one residual case, `limit == 1`, where `S` and `limit` are both 1
          and the overshoot is arithmetically unavoidable — a single-result page cannot both rank the
          ring against the files and guarantee not to drop one of them. Named rather than papered over;
          paging a one-wide page is degenerate anyway.

          The seed is still ranked against the file hits rather than appended after them, which is the
          whole reason `search_transcripts_from` takes a seed at all. Reaching the cap is still a
          truncation and still says so.
        */
        let ring_cap = ring_seed_cap(query.limit());

        let mut out = SearchOutcome::default();
        let mut scanned: HashSet<String> = HashSet::new();
        self.manager
            .for_each_buffered_event(covered, &mut |session_id, event| {
                // Membership first, the cap second (#203): an event of a session the caller may
                // not read -- another binding's, under a scoped roster -- must not be able to set
                // `truncated`, or hidden activity would show through the one flag it touches.
                if wanted
                    .as_ref()
                    .is_some_and(|wanted| !wanted.contains(session_id))
                {
                    return;
                }
                let Some(entry) = by_id.get(session_id).copied() else {
                    return;
                };
                if out.hits.len() >= ring_cap {
                    out.truncated = true;
                    return;
                }
                scanned.insert(session_id.to_owned());
                let Some(ts_ms) = kax_daemon_support::timestamps::parse_ms(&event.ts) else {
                    return;
                };
                // The constructor rather than a struct literal, which is what made this line a merge
                // hazard: #463 added `occurred_at` to `NormalizedEvent` while this was being written,
                // and a literal has to name every field, so the two changes compiled apart and not
                // together. `new` also gives the right answer here — `occurred_at` carries a *vendor
                // transcript's* own stamp, and this event came off the live replay ring, whose time is
                // `event.ts`. That is already parsed into `ts_ms` and passed to the matcher below, so
                // the field would be a second, worse copy of it.
                let normalized = kax_adapter::types::NormalizedEvent::new(
                    event.event.kind,
                    event.event.data.clone().unwrap_or(serde_json::Value::Null),
                );
                let Some(matched) = query.match_event(&normalized, ts_ms) else {
                    return;
                };
                out.hits.push(matched.into_hit(
                    HitOrigin {
                        cwd: Some(entry.cwd.as_str()),
                        machine_id: answering,
                        session_id,
                        session_name: Some(entry.name.as_str()),
                        vendor: entry.vendor,
                    },
                    event.ts.clone(),
                    Some(event.seq),
                ));
            });
        out.scanned_sessions = i64::try_from(scanned.len()).unwrap_or(i64::MAX);
        out
    }
}

/// How many ring hits may be seeded into a page of `limit` — see `ring_hits` for the arithmetic.
///
/// A named function rather than an expression inside the loop so the rule can be *tested*. The
/// property it maintains — a hit the cursor consumed is never dropped by the ranking — is invisible
/// at any single call site and is exactly the kind of invariant that gets tuned away by someone who
/// reads `limit - 1` as an off-by-one.
#[must_use]
fn ring_seed_cap(limit: usize) -> usize {
    limit.saturating_sub(1).max(1)
}

/// A transcript's mtime in epoch ms, or `0` when the filesystem will not say.
fn file_modified_ms(path: &Path) -> i64 {
    let Ok(meta) = std::fs::metadata(path) else {
        return 0;
    };
    let Ok(modified) = meta.modified() else {
        return 0;
    };
    let Ok(since) = modified.duration_since(std::time::UNIX_EPOCH) else {
        return 0;
    };
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

/// The command, if this is one. Named like `project_command` so `DaemonHost`'s match reads the same.
#[must_use]
pub fn search_command(command: &ClientCommand) -> Option<&SessionSearchCmd> {
    match command {
        ClientCommand::SessionSearchCmd(cmd) => Some(cmd),
        _ => None,
    }
}

/// The reply a caller who may not read this machine gets.
///
/// Answered, never dropped — the lesson [`crate::projects`] records. A refusal the caller cannot see
/// is indistinguishable from the daemon-predates-this-command silence the protocol's own header
/// warns about, and the client would report it as a timeout on a machine that is answering fine.
#[must_use]
pub fn search_refusal(cmd: &SessionSearchCmd) -> SessionSearchResult {
    SessionSearchResult {
        error: Some("this machine is not shared with you".to_owned()),
        hits: Vec::new(),
        machine_id: cmd.machine_id.clone(),
        next_cursor: None,
        request_id: cmd.request_id.clone(),
        scanned_bytes: 0,
        scanned_sessions: 0,
        truncated: false,
        r#type: SessionSearchResult::TYPE.to_owned(),
    }
}

/* ------------------------------------------------------------------ *
 * The relay decorator
 * ------------------------------------------------------------------ */

/// `session.search` over a relay binding: a [`ForwarderHost`] decorator.
///
/// The same shape as [`crate::fs::RelayFsHost`], and for the same reason — what a daemon hands its
/// forwarder is already a composition, and a second optional subsystem inside `kax-forwarder`
/// would put this policy in the crate that should know least about it.
///
/// No event bridge, unlike [`crate::projects::RelayProjectHost`]: a search answer goes back down the
/// requesting caller's channel and is broadcast to nobody, so `subscribe_events` passes straight
/// through. Forwarding rather than answering `Subscription::noop()` is the difference between #177
/// being fixed and being moved one layer out.
pub struct RelaySearchHost {
    inner: Arc<dyn ForwarderHost>,
    search: Arc<SearchService>,
    role_for: ProjectRoleResolver,
    /// **This binding's** machine id, stamped on every hit this surface answers with.
    ///
    /// Per binding rather than per daemon, because a daemon's bindings can genuinely carry different
    /// ids — `BindingUplinks` warns in so many words that "this box appears on that relay as two
    /// machines" when two of them cover one relay. There is no single "the daemon's id" to substitute
    /// for the echo; there is only the id of the surface a given reply leaves by, which is this.
    machine_id: String,
}

impl std::fmt::Debug for RelaySearchHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelaySearchHost").finish_non_exhaustive()
    }
}

impl RelaySearchHost {
    /// Wrap a host so its binding also answers `session.search`.
    #[must_use]
    pub fn new(
        inner: Arc<dyn ForwarderHost>,
        search: Arc<SearchService>,
        manager: &SessionManager,
        machine_id: String,
    ) -> Self {
        Self {
            inner,
            role_for: machine_role_resolver(manager),
            search,
            machine_id,
        }
    }
}

impl ForwarderHost for RelaySearchHost {
    fn list_sessions(&self) -> Vec<kax_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    fn subscribe_events(&self, handler: EventHandler) -> Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let Some(cmd) = search_command(&command) else {
                // Awaited, not spawned, for the reason `RelayFsHost` gives: `ForwarderHost::handle`
                // is async precisely so one connection's commands stay in arrival order.
                self.inner.handle(command, caller).await;
                return;
            };
            if (self.role_for)(caller).is_none() {
                caller.reply(DaemonEvent::SessionSearchResult(search_refusal(cmd)));
                return;
            }
            /*
              **Spawned, not awaited — and this arm is the one that must be.**

              `ForwarderHost::handle` is awaited by `dispatch_frame`, which is awaited inside
              `RelayForwarder`'s single `serve` loop. That loop's own comment states the consequence:
              "every relay command for this machine is strictly serialised — the next frame is not
              even decoded until this one has been answered." A search's documented cost is up to 3s
              of file sweep, plus up to 64 vendor-root walks, plus ring matching under the manager's
              state lock. Awaited, one search stalled every *other* relay client's `session.input`,
              approvals, presence and WebRTC signalling for that whole duration — and any machine
              role, `Observer` included, could ask for one on every keystroke of a type-ahead.

              The local socket has spawned from the start, with the reason spelled out there:
              "Ordering is not a search's property — it changes nothing and answers only its own
              caller." That argument is *stronger* here, where one loop serialises all users, and it
              had simply been applied to the surface where it mattered least.

              Only this arm changes. The passthrough above stays awaited, because ordering is real
              for the commands that mutate a session — a `session.input` after an `attach` must not
              overtake it. `Caller` is `Clone` precisely so an answer can be produced outside the
              dispatch, and a clone answers the same caller: both halves carry the same
              `targetUserId`, so an owned copy cannot become a broadcast by being kept.
            */
            // What this binding owns, read now rather than inside the task: the scope is the
            // binding's at the moment the caller asked, which is what `session.list` would answer.
            // A loopback caller is this machine's own user and is not scoped (#203 SB).
            let scope: Option<HashSet<String>> =
                (!crate::history::is_loopback(caller)).then(|| {
                    self.inner
                        .list_sessions()
                        .into_iter()
                        .map(|summary| summary.session_id)
                        .collect()
                });
            let cmd = cmd.clone();
            let caller = caller.clone();
            let search = Arc::clone(&self.search);
            let answering = self.machine_id.clone();
            tokio::spawn(async move {
                let result = search.search_within(&cmd, &answering, scope.as_ref()).await;
                caller.reply(DaemonEvent::SessionSearchResult(result));
            });
        })
    }

    /// The inner host's answer, unchanged: this decorator has no bulk path of its own.
    fn handles_binary(&self) -> bool {
        self.inner.handles_binary()
    }

    fn handle_binary<'a>(
        &'a self,
        frame: kax_transport::BinaryFrameMessage,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        self.inner.handle_binary(frame, caller)
    }

    fn list_local_presence(&self) -> Vec<kax_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> kax_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn emit_external_presence(&self, presence: kax_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn set_default_role(&self, user_id: &str, role: kax_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn handle_session_fork(&self, event: kax_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: kax_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.inner.refresh_archive_relay_wraps(rotate);
    }

    fn rotate_archive_session_key(&self, session_id: &str) {
        self.inner.rotate_archive_session_key(session_id);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn default_machine_name(&self) -> Option<String> {
        self.inner.default_machine_name()
    }

    fn handle_signal(&self, signal: kax_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

/// The sessions a search asked to `excludeAutomated` leaves out: every roster row the daemon marks
/// automated (#977). Empty unless asked, so a caller that predates the field searches everything.
fn excluded_automated(cmd: &SessionSearchCmd, roster: &[SearchRosterEntry]) -> HashSet<String> {
    if cmd.exclude_automated != Some(true) {
        return HashSet::new();
    }
    roster
        .iter()
        .filter(|entry| entry.automated)
        .map(|entry| entry.session_id.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_protocol::generated::{BinaryFrameHeader, Role, Vendor};
    use std::sync::Mutex;
    use std::time::Duration;

    fn manager() -> SessionManager {
        SessionManager::new(kax_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )))
    }

    /// Register `session_id` as a mirror bound to `binding` (or to none), the way discovery does.
    fn register(manager: &SessionManager, session_id: &str, binding: Option<&str>) {
        register_at(manager, session_id, binding, "C:/work");
    }

    fn register_at(manager: &SessionManager, session_id: &str, binding: Option<&str>, cwd: &str) {
        let factory: kax_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(kax_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });
        manager.register_deferred_mirror(
            session_id,
            "m1",
            Vendor::Claude,
            cwd,
            factory,
            None,
            binding.map(str::to_owned),
            None,
            None,
            None,
            kax_protocol::generated::SessionStatus::Running,
        );
    }

    fn tempdir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kaxd-search-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// A one-message Claude transcript, in the shape the transcript normalizer reads.
    fn claude_transcript(dir: &std::path::Path, text: &str) -> std::path::PathBuf {
        let path = dir.join("session.jsonl");
        let line = serde_json::json!({
            "type": "user",
            "timestamp": "2026-08-20T10:00:00.000Z",
            "message": { "role": "user", "content": text },
        });
        std::fs::write(&path, format!("{line}\n")).expect("fixture");
        path
    }

    /// A service whose only history is the one transcript file `path` names.
    fn service(manager: &SessionManager, path: std::path::PathBuf) -> Arc<SearchService> {
        let index = MirrorIndex::new();
        index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 1_755_000_000_000,
                path: path.clone(),
                session_id: "s-mirrored".to_owned(),
                vendor: Vendor::Claude,
            }]
        }));
        SearchService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            index,
        )
    }

    fn cmd(term: &str) -> SessionSearchCmd {
        SessionSearchCmd {
            after: None,
            authors: None,
            before: None,
            cursor: None,
            has: None,
            kinds: None,
            limit: None,
            machine_id: "m1".to_owned(),
            request_id: "r1".to_owned(),
            session_ids: None,
            terms: vec![term.to_owned()],
            r#type: SessionSearchCmd::TYPE.to_owned(),
            exclude_automated: None,
        }
    }

    #[tokio::test]
    async fn indexed_transcripts_follow_project_registration_even_for_local_search() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Arc::new(Mutex::new(Vec::new()));
        let mut deps = kax_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        deps.registered_folders = Some(Arc::new({
            let roots = Arc::clone(&roots);
            move || roots.lock().unwrap().clone()
        }));
        let manager = SessionManager::new(deps);
        let service = service(&manager, claude_transcript(dir.path(), "deploy"));
        let cwd = dir.path().to_str().unwrap();
        let all = cmd("deploy");
        let hidden = service.search(&all, "m1").await;
        assert!(hidden.hits.is_empty());
        assert_eq!(hidden.scanned_sessions, 0);
        register_at(&manager, "s-mirrored", None, cwd);
        let mut query = cmd("deploy");
        query.session_ids = Some(vec!["s-mirrored".to_owned()]);

        let hidden = service.search(&query, "m1").await;
        assert!(hidden.hits.is_empty());
        assert_eq!(hidden.scanned_sessions, 0);
        roots.lock().unwrap().push((
            dir.path().join("another").to_string_lossy().into_owned(),
            "other".to_owned(),
        ));
        assert_eq!(service.search(&all, "m1").await.scanned_sessions, 0);
        roots.lock().unwrap().push((cwd.to_owned(), "p".to_owned()));
        assert_eq!(service.search(&query, "m1").await.hits.len(), 1);
        assert_eq!(service.search(&all, "m1").await.hits.len(), 1);
        roots.lock().unwrap().clear();
        let removed = service.search(&query, "m1").await;
        assert!(removed.hits.is_empty());
        assert_eq!(removed.scanned_sessions, 0);
    }

    /// **A hit is stamped with the machine that answered, not the one the caller named.** #517.
    ///
    /// `SessionSearchHit.machineId` is *data*: a client reads it to decide which machine to attach to
    /// or open a session on. Echoing `cmd.machine_id` meant a caller that sent a stale or wrong id got
    /// its own assertion back on every hit and then routed to a machine that does not hold them —
    /// self-consistent, and wrong in the one direction that matters.
    ///
    /// The command here says `m1` and the answering surface says `m-real`, which is the whole test:
    /// under the echo the assertion below reads `m1` for both, and there is no arrangement of a
    /// correct implementation in which a hit carries an id its own daemon never had.
    ///
    /// The **envelope** still echoes, and that is asserted too. `SessionSearchResult.machine_id` sits
    /// beside `request_id` and answers "which request is this" — a reply that renamed itself would
    /// break correlation for a client fanning out across machines.
    #[tokio::test]
    async fn a_hit_carries_the_answering_machine_id_and_the_envelope_carries_the_callers() {
        let dir = tempdir("stamp");
        let manager = manager();
        let service = service(&manager, claude_transcript(&dir, "the deploy is wedged"));

        let result = service.search(&cmd("deploy"), "m-real").await;

        assert!(
            !result.hits.is_empty(),
            "the fixture has a hit to stamp: {result:?}"
        );
        for hit in &result.hits {
            assert_eq!(
                hit.machine_id, "m-real",
                "a hit names the machine that answered, never the id the caller asserted"
            );
        }
        assert_eq!(
            result.machine_id, "m1",
            "the envelope still echoes the request, which is what correlation means"
        );
    }

    /* -------------------------------------------------------------- *
     * The relay surface
     * -------------------------------------------------------------- */

    #[derive(Default)]
    struct Wire {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl Wire {
        /// A relay-stamped caller, spelled as `RelayForwarder::caller_for` spells it.
        fn relay_caller(self: &Arc<Self>, user_id: &str) -> Caller {
            let wire = Arc::clone(self);
            Caller::new(
                kax_daemon::ReplyContext {
                    binding_id: Some("b1".to_owned()),
                    local: false,
                    connection_id: format!("relay:m1:{user_id}"),
                    identity: Some(kax_protocol::generated::Viewer {
                        name: user_id.to_owned(),
                        user_id: user_id.to_owned(),
                        avatar: None,
                    }),
                    reply: Arc::new(move |event| wire.events.lock().unwrap().push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| unreachable!("no bulk payload here")),
            )
        }

        /// A loopback caller: no relay prefix, no relay-stamped identity, so it is the owner.
        fn local_caller(self: &Arc<Self>) -> Caller {
            let wire = Arc::clone(self);
            Caller::new(
                kax_daemon::ReplyContext {
                    binding_id: None,
                    local: true,
                    connection_id: "local-1".to_owned(),
                    identity: None,
                    reply: Arc::new(move |event| wire.events.lock().unwrap().push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| unreachable!("no bulk payload here")),
            )
        }

        /// Wait for a search reply, which the relay surface now produces **after** `handle`
        /// returns.
        ///
        /// Polling rather than a channel because the seam under test is precisely that the answer
        /// is no longer bound to the dispatch: a helper that awaited a oneshot handed to the host
        /// would re-couple the two and pass against the awaiting version this replaced.
        async fn await_result(&self) -> Vec<SessionSearchResult> {
            for _ in 0..600 {
                let found = self.results();
                if !found.is_empty() {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("no search result within 3s");
        }

        fn results(&self) -> Vec<SessionSearchResult> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|event| match event {
                    DaemonEvent::SessionSearchResult(r) => Some(r.clone()),
                    _ => None,
                })
                .collect()
        }
    }

    /// **A refusal has to be answered, not dropped.**
    ///
    /// The client cannot tell a dropped frame from a daemon that predates `session.search` — the
    /// protocol header says so — so both look like the machine timing out, and a machine that is
    /// answering fine gets reported as unreachable. Delete the `caller.reply` in the `is_none`
    /// branch and this goes red.
    #[tokio::test]
    async fn a_relay_caller_with_no_machine_role_is_refused_rather_than_ignored() {
        let dir = tempdir("refusal");
        let manager = manager();
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            &manager,
            "m1".to_owned(),
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionSearchCmd(cmd("deploy")),
            &wire.relay_caller("stranger"),
        )
        .await;

        let results = wire.results();
        assert_eq!(
            results.len(),
            1,
            "the refusal is a reply, not a silence: {results:?}"
        );
        assert_eq!(
            results[0].request_id, "r1",
            "a refusal must correlate, or it never settles"
        );
        assert_eq!(results[0].machine_id, "m1");
        assert!(
            results[0].error.is_some(),
            "a refusal says why: {:?}",
            results[0]
        );
        assert!(
            results[0].hits.is_empty(),
            "a refused search leaks no history"
        );
    }

    /// The owner's search reaches history that was never opened — the whole point of the feature.
    ///
    /// The transcript belongs to no live session: it comes from the mirror index alone, which is the
    /// case a client-side search over `store.transcripts` cannot serve at all.
    #[tokio::test]
    async fn the_owner_searches_a_transcript_no_session_has_ever_been_attached_to() {
        let dir = tempdir("owner");
        let manager = manager();
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            &manager,
            "m1".to_owned(),
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionSearchCmd(cmd("deploy")),
            &wire.local_caller(),
        )
        .await;

        // Spawned here too — this is the `RelaySearchHost`, whichever caller shape reaches it.
        let results = wire.await_result().await;
        assert_eq!(results.len(), 1, "{results:?}");
        assert!(
            results[0].error.is_none(),
            "the owner is not refused: {:?}",
            results[0]
        );
        assert_eq!(
            results[0].hits.len(),
            1,
            "the mirrored transcript matched: {:?}",
            results[0]
        );
        let hit = &results[0].hits[0];
        assert_eq!(hit.session_id, "s-mirrored");
        assert_eq!(
            hit.machine_id, "m1",
            "the reply echoes the machine the caller addressed"
        );
        assert!(
            hit.excerpt.contains("deploy"),
            "the excerpt is a window on the match: {:?}",
            hit.excerpt
        );
        assert!(
            !hit.ranges.is_empty(),
            "the client highlights from ranges, so there must be some"
        );
    }

    /// A relay caller the machine *is* shared with gets the same answer the owner got — the gate is
    /// a share check, not an owner check.
    #[tokio::test]
    async fn a_machine_sharee_searches_it_too() {
        let dir = tempdir("sharee");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        // Owned by this binding: a relay search reads only what its binding lists (#203).
        register(&manager, "s-mirrored", Some("b1"));
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            &manager,
            "m1".to_owned(),
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionSearchCmd(cmd("deploy")),
            &wire.relay_caller("guest"),
        )
        .await;

        // Awaited separately: the relay surface spawns the search, so `handle` returns before the
        // answer exists. That is the point of the change, not an inconvenience of the test.
        let results = wire.await_result().await;
        assert_eq!(results.len(), 1, "{results:?}");
        assert!(
            results[0].error.is_none(),
            "an observer reads: {:?}",
            results[0]
        );
        assert_eq!(results[0].hits.len(), 1);
    }

    /// #203: a machine enrolled by two accounts is two bindings, and a relay search over one of
    /// them must not return the other's transcripts -- nor an unbound mirror's, nor a tracked
    /// transcript no session has been registered for yet. The local socket still searches it all.
    #[tokio::test]
    async fn a_relay_search_never_returns_another_bindings_transcript() {
        for (owner, label) in [
            (Some("b2"), "another account's binding"),
            (None, "an unbound mirror"),
        ] {
            let dir = tempdir("cross-binding");
            let manager = manager();
            manager.set_default_role("guest", Role::Observer);
            register(&manager, "s-mirrored", owner);
            let service = service(&manager, claude_transcript(&dir, "the deploy is wedged"));
            let host = RelaySearchHost::new(
                Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
                Arc::clone(&service),
                &manager,
                "m1".to_owned(),
            );
            let wire = Arc::new(Wire::default());
            host.handle(
                ClientCommand::SessionSearchCmd(cmd("deploy")),
                &wire.relay_caller("guest"),
            )
            .await;
            let results = wire.await_result().await;
            assert_eq!(results.len(), 1, "{label}: {results:?}");
            assert!(
                results[0].hits.is_empty(),
                "{label}: a relay caller on b1 read {:?}",
                results[0].hits
            );
            // The same transcript is found by an unscoped (local) search, so the empty answer
            // above is the scope and not a broken fixture.
            assert_eq!(
                service.search(&cmd("deploy"), "m1").await.hits.len(),
                1,
                "{label}"
            );
        }

        // Tracked but not registered: no binding owns it, so a relay search drops it.
        let dir = tempdir("unregistered");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            &manager,
            "m1".to_owned(),
        );
        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionSearchCmd(cmd("deploy")),
            &wire.relay_caller("guest"),
        )
        .await;
        assert!(wire.await_result().await[0].hits.is_empty());
    }

    /// The spawned search still answers the caller that asked for it.
    ///
    /// **What this does not assert, deliberately: that `handle` returns before the search does.**
    /// That is the property the change is for — `ForwarderHost::handle` is awaited inside
    /// `RelayForwarder`'s single `serve` loop, whose comment records that "every relay command for
    /// this machine is strictly serialised" — but it cannot be read honestly from here. The search
    /// does synchronous `std::fs` I/O, so it never yields: on a current-thread runtime the spawned
    /// task runs to completion the moment awaiting `handle` hands the scheduler control, and a
    /// timing assertion would measure the fixture rather than the ordering. An earlier draft of
    /// this test asserted "no result yet" and failed for exactly that reason.
    ///
    /// So the non-blocking property is structural (the arm spawns) and belongs to the `serve`
    /// loop's own integration coverage, not to a unit test that would have to lie to pass. What is
    /// pinned here is the half that *can* be: a spawned answer still reaches its own caller, with
    /// the same identity, rather than being dropped or broadcast.
    #[tokio::test]
    async fn a_spawned_search_still_answers_its_caller() {
        let dir = tempdir("nonblocking");
        let manager = manager();
        // A role, as `a_machine_sharee_searches_it_too` sets one: without it the resolver refuses
        // and the reply is an error with no hits, which would pass `results.len() == 1` while
        // proving nothing about the spawned search.
        manager.set_default_role("owner", Role::Observer);
        register(&manager, "s-mirrored", Some("b1"));
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            &manager,
            "m1".to_owned(),
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionSearchCmd(cmd("deploy")),
            &wire.relay_caller("owner"),
        )
        .await;

        let results = wire.await_result().await;
        assert_eq!(results.len(), 1, "the spawned search answered: {results:?}");
        assert_eq!(results[0].hits.len(), 1);
    }

    /// A **refusal stays synchronous**, and is not spawned with everything else.
    ///
    /// It costs a map lookup and reads no file, so deferring it would add a task hop to the one
    /// answer that has nothing to wait for. Pinned because the obvious refactor — spawn the whole
    /// arm — passes every other test here.
    #[tokio::test]
    async fn a_refusal_is_answered_without_leaving_the_dispatch() {
        let dir = tempdir("refusal-sync");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            &manager,
            "m1".to_owned(),
        );
        // No machine role for this caller: `machine_role_resolver` answers `None`.
        let host = RelaySearchHost {
            role_for: Arc::new(|_| None),
            ..host
        };

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionSearchCmd(cmd("deploy")),
            &wire.relay_caller("nobody"),
        )
        .await;

        let results = wire.results();
        assert_eq!(
            results.len(),
            1,
            "the refusal was already on the wire when handle returned"
        );
        assert!(
            results[0].error.is_some(),
            "and it is a refusal: {:?}",
            results[0]
        );
    }

    /// Everything this decorator does not own still reaches the host beneath it.
    #[tokio::test]
    async fn every_other_command_passes_through() {
        let dir = tempdir("passthrough");
        let manager = manager();
        let host = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, "hello")),
            &manager,
            "m1".to_owned(),
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionList(kax_protocol::generated::SessionList {
                r#type: kax_protocol::generated::SessionList::TYPE.to_owned(),
            }),
            &wire.local_caller(),
        )
        .await;

        assert!(
            wire.results().is_empty(),
            "a session.list is not a search result"
        );
        assert!(
            !wire.events.lock().unwrap().is_empty(),
            "the inner host answered session.list, so the passthrough is real"
        );
    }

    /// **Two bindings, one service, two different ids — and each hit carries its own host's.**
    ///
    /// The service-level test a few functions up proves the *stamp*; it does not prove the *wiring*,
    /// and an independent review pointed out that every host test until now passed `"m1"`, matching
    /// the command fixture, so `RelaySearchHost::handle` reverting to `cmd.machine_id` would have
    /// gone unnoticed. This is the wiring: two hosts over one shared `SearchService`, answering the
    /// same command, and neither may answer with the other's id or with the caller's.
    ///
    /// Sharing the service is the point rather than incidental — it is the property
    /// `SearchService`'s header defends, and the reason the id could not simply live on it.
    #[tokio::test]
    async fn two_bindings_over_one_service_each_stamp_their_own_machine_id() {
        let dir = tempdir("two-bindings");
        let manager = manager();
        // One service, two hosts, exactly as `binding_host` builds one per binding.
        let shared = service(&manager, claude_transcript(&dir, "the deploy is wedged"));
        let host_a = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b-a")),
            Arc::clone(&shared),
            &manager,
            "m-alpha".to_owned(),
        );
        let host_b = RelaySearchHost::new(
            Arc::new(kax_forwarder::ManagerHost::new(manager.clone(), "b-b")),
            shared,
            &manager,
            "m-beta".to_owned(),
        );

        // The command asserts `m1`, which is neither host's id: an echo answers `m1` twice, and a
        // daemon-wide id answers the same thing twice. Only per-binding gives two answers.
        // A plain `async fn` rather than an async closure: a closure taking `&RelaySearchHost` and
        // returning a future cannot express that the borrow outlives the future without HRTB gymnastics.
        async fn answered(host: &RelaySearchHost) -> SessionSearchResult {
            let wire = Arc::new(Wire::default());
            host.handle(
                ClientCommand::SessionSearchCmd(cmd("deploy")),
                &wire.local_caller(),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Some(result) = wire.results().into_iter().next() {
                        return result;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the search was answered")
        }

        let from_a = answered(&host_a).await;
        let from_b = answered(&host_b).await;

        assert!(!from_a.hits.is_empty(), "the fixture has a hit: {from_a:?}");
        assert!(
            from_a.hits.iter().all(|h| h.machine_id == "m-alpha"),
            "{:?}",
            from_a.hits
        );
        assert!(
            from_b.hits.iter().all(|h| h.machine_id == "m-beta"),
            "{:?}",
            from_b.hits
        );
        // And the envelopes still echo the caller, on both.
        assert_eq!(from_a.machine_id, "m1");
        assert_eq!(from_b.machine_id, "m1");
    }

    /* -------------------------------------------------------------- *
     * The local socket
     * -------------------------------------------------------------- */

    #[derive(Default)]
    struct Collector {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl kax_transport::ReplyChannel for Collector {
        fn reply(&self, event: &DaemonEvent) {
            self.events.lock().unwrap().push(event.clone());
        }
    }

    /// **The second dispatch path, which fails silently when it is missed.**
    ///
    /// `SessionManager::handle` ends in a catch-all `_ => {}`, so a `session.search` that
    /// `DaemonHost` does not claim is not an error — it is a request nobody ever answers, and the
    /// desktop client reports its own local daemon as having timed out. Drop the `with_search` call
    /// or the dispatch branch and this test runs to its deadline and fails.
    #[tokio::test]
    async fn the_local_socket_answers_a_search_rather_than_dropping_it() {
        use kax_transport::SessionHost;

        let dir = tempdir("local-socket");
        let manager = manager();
        let host = crate::host::DaemonHost::new(
            manager.clone(),
            None,
            Arc::new(|| unreachable!("daemon.info is not asked for here")),
            Arc::new(|| {}),
        )
        .with_search(
            service(&manager, claude_transcript(&dir, "the deploy is wedged")),
            "m1".to_owned(),
        );

        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(kax_transport::ReplyContext::new(
            "c1".to_owned(),
            true,
            Arc::clone(&channel) as Arc<dyn kax_transport::ReplyChannel>,
        ));
        host.handle(ClientCommand::SessionSearchCmd(cmd("deploy")), &ctx);

        // The branch spawns, so the reply lands on another task. Polled against a deadline rather
        // than slept on, so a regression is a named timeout instead of a flake.
        let reply = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let found = channel
                    .events
                    .lock()
                    .unwrap()
                    .iter()
                    .find_map(|event| match event {
                        DaemonEvent::SessionSearchResult(r) => Some(r.clone()),
                        _ => None,
                    });
                if let Some(found) = found {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect(
            "the local socket must answer session.search; a dropped command reads as a timeout",
        );

        assert_eq!(reply.request_id, "r1");
        assert!(reply.error.is_none(), "{reply:?}");
        assert_eq!(
            reply.hits.len(),
            1,
            "the same engine answers on both surfaces: {reply:?}"
        );
    }

    /* -------------------------------------------------------------- *
     * The replay rings
     * -------------------------------------------------------------- */

    /// A manager with one live session whose ring holds `text`, and nothing on disk for it.
    async fn live_manager(text: &str) -> SessionManager {
        live_manager_with(text, &["s-live"]).await
    }

    /// The same, with one live session per id in `ids`.
    async fn live_manager_with(text: &str, ids: &[&'static str]) -> SessionManager {
        use kax_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};

        let adapter = FakeAdapter::new(FakeAdapterOptions {
            id: "fake".to_owned(),
            keep_open: true,
            scripted: vec![kax_daemon::NormalizedEvent::new(
                kax_protocol::generated::EventKind::AssistantText,
                serde_json::json!({ "text": text }),
            )],
            ..FakeAdapterOptions::default()
        });
        let mut registry = kax_daemon::AdapterRegistry::new();
        registry.register(adapter);
        let mut deps = kax_daemon::Deps::new(Arc::new(registry));
        deps.new_id = seq_ids(ids);
        let manager = SessionManager::new(deps);

        for _ in ids {
            spawn_one(&manager).await;
        }
        // The scripted event travels on the pump task, so let it land in the ring.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        manager
    }

    /// One `session.spawn` at the `fake` adapter, replies discarded.
    async fn spawn_one(manager: &SessionManager) {
        manager
            .handle(
                ClientCommand::SessionSpawn(kax_protocol::generated::SessionSpawn {
                    args: kax_protocol::generated::SpawnArgs {
                        permission_mode: None,
                        adapter_id: Some("fake".to_owned()),
                        cols: None,
                        endpoint: None,
                        env: None,
                        extra: std::collections::BTreeMap::new(),
                        mcp_servers: None,
                        mode: None,
                        model: None,
                        profile_id: None,
                        rows: None,
                    },
                    conversation_id: None,
                    cwd: Some("/x".to_owned()),
                    machine_id: "m1".to_owned(),
                    request_id: None,
                    r#type: kax_protocol::generated::SessionSpawn::TYPE.to_owned(),
                    target: None,
                    vendor: Vendor::Claude,
                }),
                &kax_daemon::ReplyContext {
                    binding_id: None,
                    local: false,
                    connection_id: "c1".to_owned(),
                    identity: None,
                    reply: Arc::new(|_| {}),
                },
            )
            .await;
    }

    /// The seed cap leaves room for at least one file hit — the #461 invariant, as arithmetic.
    ///
    /// `search_transcripts_from` stops a target's scan once `hits.len() >= limit` and then ranks and
    /// cuts to `limit`. With a seed of `S`, the scan pushes `limit - S` hits and `finish` truncates
    /// nothing **iff** `S <= limit - 1`. At `S >= limit` — which `limit * 8` made the normal case —
    /// the first file hit is consumed by the cursor and may then be ranked off the page, where no
    /// later request can reach it.
    #[test]
    fn the_ring_seed_always_leaves_room_for_a_file_hit() {
        for limit in 2..=kax_adapter::search::SEARCH_LIMIT_MAX {
            let cap = ring_seed_cap(limit);
            assert!(
                cap < limit,
                "a seed of {cap} fills a page of {limit} and can cost a file hit"
            );
            assert!(
                cap >= 1,
                "a cap of zero would make a live message unfindable"
            );
        }
        // The residual case, recorded rather than hidden: a one-wide page cannot both rank the ring
        // against the files and promise not to drop one of them.
        assert_eq!(ring_seed_cap(1), 1);
        assert_eq!(ring_seed_cap(0), 1, "and a zero limit cannot underflow");
    }

    /// A service with an empty mirror index: whatever it finds came from a ring.
    fn ringonly_service(manager: &SessionManager) -> Arc<SearchService> {
        SearchService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            MirrorIndex::new(),
        )
    }

    /// **A ring hit belongs to the first page, and to no other.**
    ///
    /// The cursor indexes the *file* sweep — a buffered event has no position in it — so a second
    /// page that recomputed the rings would hand back the same live message again, and the
    /// newest-first ranking would put it back at the top every time. Drop the `cmd.cursor.is_none()`
    /// guard in `search` and the second assertion here goes red.
    #[tokio::test]
    async fn a_live_message_is_found_on_the_first_page_and_not_repeated_on_the_next() {
        let manager = live_manager("the deploy is wedged").await;
        let service = ringonly_service(&manager);

        let first = service.search(&cmd("deploy"), "m1").await;
        assert_eq!(first.hits.len(), 1, "the ring is searched: {first:?}");
        assert_eq!(first.hits[0].session_id, "s-live");
        assert!(
            first.hits[0].seq.is_some(),
            "a ring hit knows its position in the stream"
        );

        let mut paged = cmd("deploy");
        paged.cursor = Some("0:0:0:".to_owned());
        let second = service.search(&paged, "m1").await;
        assert!(
            second.hits.is_empty(),
            "page two is the file sweep alone: {second:?}"
        );
    }

    /// #203: the replay rings are scoped too. A live session outside the caller's binding scope
    /// contributes no hit and does not count as scanned; inside it, it is found.
    #[tokio::test]
    async fn a_scoped_search_does_not_read_another_bindings_live_ring() {
        let manager = live_manager("the deploy is wedged").await;
        let service = ringonly_service(&manager);
        let nothing: HashSet<String> = HashSet::new();
        let outside = service
            .search_within(&cmd("deploy"), "m1", Some(&nothing))
            .await;
        assert!(outside.hits.is_empty(), "{outside:?}");
        assert_eq!(outside.scanned_sessions, 0);
        assert!(!outside.truncated);
        let mine: HashSet<String> = ["s-live".to_owned()].into_iter().collect();
        let inside = service
            .search_within(&cmd("deploy"), "m1", Some(&mine))
            .await;
        assert_eq!(inside.hits.len(), 1, "{inside:?}");
    }

    /* -------------------------------------------------------------- *
     * The lookup cap
     * -------------------------------------------------------------- */

    /// A `LocateTranscript` that hands every session the same fixture and counts who asked.
    struct CountingLocate {
        path: std::path::PathBuf,
        asked: Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl LocateTranscript for CountingLocate {
        async fn locate(
            &self,
            _vendor: Vendor,
            session_id: &str,
            _vendor_session_id: Option<&str>,
        ) -> Option<std::path::PathBuf> {
            self.asked.lock().unwrap().push(session_id.to_owned());
            Some(self.path.clone())
        }
    }

    /// **`in:<session>` is applied before the lookup cap, not after it.**
    ///
    /// The cap is spent walking vendor roots, and the engine's own session filter runs long after
    /// the target list is built — so a search naming one session would otherwise spend the whole
    /// budget on sessions the caller did not ask about and then report the one they *did* ask about
    /// as unscanned. With the cap at one and two live sessions, dropping the `wanted` guard in
    /// `targets` makes this return nothing.
    #[tokio::test]
    async fn a_named_session_is_looked_up_even_when_it_is_last_past_the_cap() {
        let dir = tempdir("named-past-cap");
        let manager = live_manager_with("nothing to match here", &["s-first", "s-second"]).await;
        let locate = Arc::new(CountingLocate {
            asked: Mutex::new(Vec::new()),
            path: claude_transcript(&dir, "the deploy is wedged"),
        });

        let service = Arc::new(
            SearchService::unshared(
                manager.clone(),
                Arc::clone(&locate) as Arc<dyn LocateTranscript>,
                MirrorIndex::new(),
            )
            .with_locate_cap(1),
        );

        let mut only_second = cmd("deploy");
        only_second.session_ids = Some(vec!["s-second".to_owned()]);
        let result = service.search(&only_second, "m1").await;

        assert_eq!(
            locate.asked.lock().unwrap().as_slice(),
            ["s-second"],
            "the one lookup goes to the session the caller named"
        );
        assert_eq!(
            result.hits.len(),
            1,
            "which means it is searched: {result:?}"
        );
        assert_eq!(result.hits[0].session_id, "s-second");
        assert!(!result.truncated, "nothing was left out: {result:?}");
    }

    /// #977: `excludeAutomated` leaves an agent's run out **before** the limit, so the reader's own
    /// conversations are not crowded off the page - and out of the rings too. Without the flag the
    /// same run is searched, so a client that predates it loses nothing.
    #[tokio::test]
    async fn exclude_automated_leaves_agents_runs_out_before_the_limit() {
        let dir = tempdir("exclude-automated");
        let manager = live_manager_with("nothing to match here", &["s-person"]).await;
        manager.register_deferred_mirror_with_origin(
            "agent-run",
            "m1",
            Vendor::Claude,
            "/x",
            Arc::new(|_offset| {
                Box::pin(async { Err(kax_daemon::AgentError::new("not attached in this test")) })
            }),
            None,
            None,
            None,
            None,
            None,
            kax_protocol::generated::SessionStatus::Ended,
            Some(kax_daemon::MirrorSpawnOrigin {
                source: kax_protocol::generated::SessionSpawnSource::ClaudeSdk,
                detail: None,
            }),
        );
        let locate = Arc::new(CountingLocate {
            asked: Mutex::new(Vec::new()),
            path: claude_transcript(&dir, "the deploy is wedged"),
        });
        let service = Arc::new(SearchService::unshared(
            manager.clone(),
            Arc::clone(&locate) as Arc<dyn LocateTranscript>,
            MirrorIndex::new(),
        ));

        let mut hide = cmd("deploy");
        hide.exclude_automated = Some(true);
        hide.limit = Some(1);
        let hidden = service.search(&hide, "m1").await;
        let ids: Vec<&str> = hidden.hits.iter().map(|h| h.session_id.as_str()).collect();
        assert_eq!(
            ids,
            ["s-person"],
            "the one slot goes to the person's session: {hidden:?}"
        );

        let everything = service.search(&cmd("deploy"), "m1").await;
        let mut ids: Vec<&str> = everything
            .hits
            .iter()
            .map(|h| h.session_id.as_str())
            .collect();
        ids.sort_unstable();
        assert_eq!(
            ids,
            ["agent-run", "s-person"],
            "unasked, nothing is left out"
        );
    }

    /* -------------------------------------------------------------- *
     * The index cell
     * -------------------------------------------------------------- */

    /// Unset reads as "no history", which is also the honest answer under `--no-mirror`.
    #[test]
    fn an_unpublished_index_is_empty_rather_than_a_panic() {
        assert!(MirrorIndex::new().transcripts().is_empty());
    }
}
