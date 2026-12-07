//! Ported from `packages/daemon/src/mirror-discovery.test.ts`.
//!
//! The TypeScript builds a real `SessionManager` per case and asserts on the `DaemonEventMsg`
//! stream. Here the manager is [`RecordingManager`], and the assertions are on the same calls the
//! manager would have turned into those events — `registerDeferredMirror` is
//! `session.lifecycle{created}`, `markStatus(ended)` is `session.lifecycle{ended}`, `dropMirror`
//! is the eviction that emits `ended` before dropping the summary. Cases the TypeScript does not
//! have are marked **new**.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use cadre_protocol::generated::Vendor;

use super::*;
use crate::testing::TempDir;

#[test]
fn mirror_timestamps_preserve_signed_years_and_the_epoch_fallback() {
    use time::macros::utc_datetime;

    let min_ms = utc_datetime!(-262143-01-01 00:00:00).unix_timestamp() * 1_000;
    let max_ms = utc_datetime!(+262142-12-31 23:59:59).unix_timestamp() * 1_000 + 999;
    for (ms, expected) in [
        (min_ms, "-262143-01-01T00:00:00.000Z"),
        (max_ms, "+262142-12-31T23:59:59.999Z"),
        (-1, "1969-12-31T23:59:59.999Z"),
        (min_ms - 1, "1970-01-01T00:00:00.000Z"),
        (max_ms + 1, "1970-01-01T00:00:00.000Z"),
        (i64::MAX, "1970-01-01T00:00:00.000Z"),
    ] {
        assert_eq!(iso_8601(ms), expected);
    }
}

// ── The seam doubles ──────────────────────────────────────────────────────────────────────────

/// What discovery asked the manager to do, in order. One string per call so a test can assert on
/// a sequence the way the TypeScript asserts on `events.map(e => `${e.change}:${e.sessionId}`)`.
#[derive(Default)]
struct RecordingManager {
    disabled: Mutex<HashSet<Vendor>>,
    calls: Mutex<Vec<String>>,
    registered: Mutex<Vec<DeferredMirror<TestTail>>>,
    claimed: Mutex<HashSet<String>>,
    liveness_refreshes: AtomicUsize,
    /// The `locate` cache, as the daemon holds it. A real `MirrorEntrySet` rather than a stub,
    /// because the freshness rule under test lives *in* the set — a double with its own comparison
    /// would be asserting the double.
    entries: Mutex<crate::mirror_entry::MirrorEntrySet>,
    /// What a session's tailer claims to have read, when the test is playing one. `None` — the
    /// default — is "this mirror has no tailer", which is what a deferred one really answers and
    /// what leaves the stall watchdog disarmed for every test that is not about it.
    offsets: Mutex<HashMap<String, u64>>,
    /// Sessions a live process outside the daemon holds, as the liveness probe would report them.
    /// Empty by default, which is "no signal" and leaves growth as the only witness.
    occupied: Mutex<HashSet<String>>,
    /// The #1476 repair calls, kept off `calls` because a dozen older cases assert that log as an
    /// exact sequence and a repair is not a roster action. `claimed:<id>` / `orphan:<id>:<dated>`.
    attached: Mutex<Vec<String>>,
}

/// The adapter's session handle, opaque to discovery. A unit struct is enough: discovery never
/// looks inside one, which is the property the `Tail` type parameter exists to keep honest.
#[derive(Debug, PartialEq, Eq)]
struct TestTail;

impl RecordingManager {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn registered_ids(&self) -> Vec<String> {
        self.registered
            .lock()
            .unwrap()
            .iter()
            .map(|m| m.session_id.clone())
            .collect()
    }

    fn push(&self, call: impl Into<String>) {
        self.calls.lock().unwrap().push(call.into());
    }
}

#[async_trait::async_trait]
impl MirrorManager<TestTail> for RecordingManager {
    fn vendor_enabled(&self, vendor: Vendor) -> bool {
        !self.disabled.lock().unwrap().contains(&vendor)
    }
    fn is_claimed(&self, id: &str) -> bool {
        self.claimed.lock().unwrap().contains(id)
    }

    fn mark_modified(&self, session_id: &str, modified_at: &str) {
        self.push(format!("modified:{session_id}:{modified_at}"));
    }

    fn is_occupied(&self, session_id: &str) -> bool {
        self.occupied.lock().unwrap().contains(session_id)
    }

    fn mark_status(&self, session_id: &str, status: MirrorStatus) {
        let status = match status {
            MirrorStatus::Running => "running",
            MirrorStatus::Ended => "ended",
        };
        self.push(format!("{status}:{session_id}"));
    }

    /// Recorded distinctly for the two answers, because they are two answers. `untitled:` is the
    /// derivation having *run* and found nothing — the call that releases a row a client is holding
    /// back, and therefore the one a test asserting that behaviour has to be able to see.
    fn mark_title(&self, session_id: &str, title: Option<&str>) {
        match title {
            Some(title) => self.push(format!("title:{session_id}:{title}")),
            None => self.push(format!("untitled:{session_id}")),
        }
    }

    /// Recorded separately from `mark_title`, because #485 made them two different decisions: the
    /// local roster is always named, and only a publishable conversation's name is *stored*. A
    /// harness that folded them into one call could not tell a skipped write from a skipped title.
    async fn remember_title(&self, session_id: &str, title: &str, size: u64, cwd: &str) {
        self.push(format!("remembered:{session_id}:{title}:{size}:{cwd}"));
    }

    fn register_deferred_mirror(&self, mirror: DeferredMirror<TestTail>) {
        self.push(format!("created:{}", mirror.session_id));
        self.registered.lock().unwrap().push(mirror);
    }

    async fn attach_claimed(&self, _path: &Path, location: &MirrorLocation, machine_id: &str) {
        self.attached
            .lock()
            .unwrap()
            .push(format!("claimed:{}:{machine_id}", location.session_id));
    }

    async fn attach_orphan(
        &self,
        _path: &Path,
        location: &MirrorLocation,
        created_ms: Option<i64>,
        machine_id: &str,
    ) {
        self.attached.lock().unwrap().push(format!(
            "orphan:{}:{machine_id}:{}",
            location.session_id,
            if created_ms.is_some() {
                "dated"
            } else {
                "undated"
            }
        ));
    }

    async fn drop_mirror(&self, session_id: &str) {
        self.push(format!("dropped:{session_id}"));
    }

    async fn refresh_liveness(&self) {
        self.liveness_refreshes.fetch_add(1, Ordering::SeqCst);
    }

    fn cached_entry(
        &self,
        path: &Path,
        vendor: Vendor,
        size: u64,
        modified_ms: i64,
    ) -> Option<CachedLocate> {
        self.entries
            .lock()
            .unwrap()
            .fresh(
                &path.display().to_string(),
                crate::mirror_entry::vendor_key(vendor),
                size,
                modified_ms,
            )
            .map(
                |record| match (&record.session_id, &record.resume_id, &record.cwd) {
                    (Some(session_id), Some(resume_id), Some(cwd)) => {
                        CachedLocate::Located(MirrorLocation {
                            vendor,
                            session_id: session_id.clone(),
                            resume_id: resume_id.clone(),
                            cwd: cwd.clone(),
                            parent_session_id: record.parent_session_id.clone(),
                            parent_tool_call_id: record.parent_tool_call_id.clone(),
                            subagent_path: record.subagent_path.clone(),
                            spawn_source: None,
                            spawn_source_detail: None,
                        })
                    }
                    _ => CachedLocate::Refused,
                },
            )
    }

    async fn remember_entry(
        &self,
        path: &Path,
        vendor: Vendor,
        size: u64,
        modified_ms: i64,
        located: Option<&MirrorLocation>,
    ) {
        // Deliberately **not** pushed onto `calls`: that log is asserted on as an exact sequence by
        // a dozen older cases, and a cache write is not a manager action they are about. The cache is
        // observed through `cached_paths` instead.
        self.entries
            .lock()
            .unwrap()
            .insert(crate::mirror_entry::MirrorEntryRecord {
                path: path.display().to_string(),
                vendor: crate::mirror_entry::vendor_key(vendor).to_string(),
                session_id: located.map(|l| l.session_id.clone()),
                resume_id: located.map(|l| l.resume_id.clone()),
                cwd: located.map(|l| l.cwd.clone()),
                size,
                modified_ms,
                updated_at: format!("2026-08-30T00:00:00.{modified_ms:03}Z"),
                parent_session_id: located.and_then(|l| l.parent_session_id.clone()),
                parent_tool_call_id: located.and_then(|l| l.parent_tool_call_id.clone()),
                subagent_path: located.and_then(|l| l.subagent_path.clone()),
                rules: Some(crate::mirror_entry::LOCATE_RULES),
                spawn_source: None,
                spawn_source_detail: None,
            });
    }

    fn cached_paths(&self) -> Vec<String> {
        self.entries.lock().unwrap().paths()
    }

    async fn forget_entries(&self, paths: &[String]) {
        self.entries.lock().unwrap().forget(paths);
    }

    fn tail_offset(&self, session_id: &str) -> Option<u64> {
        self.offsets.lock().unwrap().get(session_id).copied()
    }

    async fn remirror(&self, session_id: &str) {
        self.push(format!("remirrored:{session_id}"));
    }
}

/// A stand-in for `locateClaude` / `locateCodex`: session id from the filename, `cwd` from the
/// first JSON line. Reduced deliberately — the real ones live in `@cadre/adapter`, which is not
/// this crate, and a copy of them here would be a second source of truth for a parse this module
/// does not own.
struct TestLocator {
    vendor: Vendor,
    /// How often `title` was asked, so a test can pin *when* titles are derived rather than only
    /// that they are.
    title_calls: AtomicUsize,
    /// How often `locate` was asked. The `mirror_entry` cache exists to drive this to zero for a
    /// file that has not changed, and "the roster filled without opening anything" is a claim only a
    /// counter can support.
    locate_calls: AtomicUsize,
}

#[async_trait::async_trait]
impl MirrorLocator for TestLocator {
    /// The `title` field of the file's **last** JSON line, and a count of every call.
    ///
    /// Deliberately not the real derivation — that lives in `@cadre/adapter`, which is not this crate
    /// (the same reason `locate` here is a reduced parse). What this double is for is the *schedule*:
    /// which pass asks, how often, and in what order.
    async fn title(&self, path: &Path) -> Option<String> {
        self.title_calls.fetch_add(1, Ordering::SeqCst);
        let raw = tokio::fs::read_to_string(path).await.ok()?;
        let last = raw.lines().rfind(|l| !l.trim().is_empty())?;
        let value: serde_json::Value = serde_json::from_str(last).ok()?;
        Some(value.get("title")?.as_str()?.to_string())
    }

    async fn locate(&self, path: &Path) -> Option<MirrorLocation> {
        self.locate_calls.fetch_add(1, Ordering::SeqCst);
        let stem = path.file_stem()?.to_str()?.to_string();
        let raw = tokio::fs::read_to_string(path).await.ok()?;
        let first = raw.lines().next()?;
        let value: serde_json::Value = serde_json::from_str(first).ok()?;
        let (session_id, cwd) = match self.vendor {
            Vendor::Claude => (stem, value.get("cwd")?.as_str()?.to_string()),
            Vendor::Codex => {
                let payload = value.get("payload")?;
                (
                    payload.get("id")?.as_str()?.to_string(),
                    payload.get("cwd")?.as_str()?.to_string(),
                )
            }
            // No transcript layout, because an ACP agent need not write a transcript — which is
            // the whole of D12's argument. `None` is a locator saying "this file is not one of
            // mine", which is the true answer for every file.
            Vendor::Gemini => return None,
        };
        // CADRE's own host stamps `sdk-rs`, as the real locator reads it (`spawn_source.rs`).
        let spawn_source = (value.get("entrypoint").and_then(serde_json::Value::as_str)
            == Some("sdk-rs"))
        .then_some(cadre_protocol::generated::SessionSpawnSource::Cadre);
        Some(MirrorLocation {
            vendor: self.vendor,
            resume_id: session_id.clone(),
            session_id,
            cwd,
            parent_session_id: None,
            parent_tool_call_id: None,
            subagent_path: None,
            spawn_source,
            spawn_source_detail: None,
        })
    }
}

/// A locator that refuses every path and counts how often it was asked — the shape the
/// agent-session rules produce, where `locate` reads a file only to reject it.
#[derive(Default)]
struct RefusingLocator {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl MirrorLocator for RefusingLocator {
    async fn locate(&self, _path: &Path) -> Option<MirrorLocation> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        None
    }
}

/// An adapter that counts `start()` calls instead of tailing a real file — the TypeScript's
/// `countingSource`.
#[derive(Default)]
struct CountingAdapter {
    starts: AtomicUsize,
    args: Mutex<Vec<MirrorStartOptions>>,
}

#[async_trait::async_trait]
impl MirrorAdapter<TestTail> for CountingAdapter {
    async fn start(&self, options: MirrorStartOptions) -> Result<TestTail, String> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        self.args.lock().unwrap().push(options);
        Ok(TestTail)
    }
}

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_disabled_provider_is_not_discovered_or_indexed_and_can_be_enabled_again() {
    for vendor in [Vendor::Claude, Vendor::Codex] {
        let root = TempDir::new("plugin-off-mirror");
        let path = match vendor {
            Vendor::Claude => write_transcript(&root, "s1", "/repo"),
            _ => write_rollout(&root, "s1", "/repo"),
        };
        let f = build(
            |adapter| {
                vec![match vendor {
                    Vendor::Claude => claude_source(&[root.path()], adapter),
                    _ => codex_source(&[root.path()], adapter),
                }]
            },
            None,
            MirrorTuning::default(),
            None,
        );
        f.manager.disabled.lock().unwrap().insert(vendor);
        f.discovery.scan_once().await;
        f.discovery.scan_paths([path.clone()]).await;
        assert!(
            f.manager.registered_ids().is_empty(),
            "a disabled provider was discovered"
        );
        f.manager.disabled.lock().unwrap().clear();
        f.discovery.scan_once().await;
        assert_eq!(f.manager.registered_ids(), vec!["s1"]);
        assert_eq!(f.discovery.tracked_transcripts().len(), 1);
        f.manager.disabled.lock().unwrap().insert(vendor);
        f.discovery.scan_once().await;
        assert!(f.discovery.tracked_transcripts().is_empty());
        f.manager.disabled.lock().unwrap().clear();
        f.discovery.scan_once().await;
        assert_eq!(f.discovery.tracked_transcripts().len(), 1);
        assert_eq!(
            f.manager.registered_ids(),
            vec!["s1"],
            "enabling duplicated the mirror"
        );
    }
}

#[tokio::test]
async fn provider_probes_are_excluded_from_cold_and_cached_discovery() {
    for vendor in [Vendor::Claude, Vendor::Codex] {
        for cached in [false, true] {
            let root = TempDir::new("cadre-probe-mirror-test");
            let cwd = std::env::temp_dir()
                .join("cadre-probe-Ab12Cd")
                .display()
                .to_string();
            let path = root.path().join("probe.jsonl");
            let value = match vendor {
                Vendor::Claude => serde_json::json!({"cwd": cwd}),
                _ => serde_json::json!({"payload": {"id": "probe", "cwd": cwd}}),
            };
            std::fs::write(&path, value.to_string()).unwrap();
            let ordinary_path = root.path().join("ordinary.jsonl");
            let ordinary = match vendor {
                Vendor::Claude => serde_json::json!({"cwd": "/workspace/cadre-probe-Ab12Cd"}),
                _ => {
                    serde_json::json!({"payload": {"id": "ordinary", "cwd": "/workspace/cadre-probe-Ab12Cd"}})
                }
            };
            std::fs::write(&ordinary_path, ordinary.to_string()).unwrap();
            let f = build(
                |adapter| {
                    vec![match vendor {
                        Vendor::Claude => claude_source(&[root.path()], adapter),
                        _ => codex_source(&[root.path()], adapter),
                    }]
                },
                Some("relay-binding"),
                MirrorTuning::default(),
                None,
            );
            if cached {
                let stat = std::fs::metadata(&path).unwrap();
                let modified_ms = stat
                    .modified()
                    .unwrap()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_millis() as i64;
                f.manager
                    .remember_entry(
                        &path,
                        vendor,
                        stat.len(),
                        modified_ms,
                        Some(&MirrorLocation {
                            vendor,
                            session_id: "probe".into(),
                            resume_id: "probe".into(),
                            cwd,
                            parent_session_id: None,
                            parent_tool_call_id: None,
                            subagent_path: None,
                            spawn_source: None,
                            spawn_source_detail: None,
                        }),
                    )
                    .await;
            }
            f.discovery.adopt_recent(64).await;
            f.discovery.scan_paths([path.clone()]).await;
            assert_eq!(
                f.manager.registered_ids(),
                vec!["ordinary"],
                "{vendor:?}, cached={cached}"
            );
            let stat = std::fs::metadata(&path).unwrap();
            let modified_ms = stat
                .modified()
                .unwrap()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64;
            assert!(
                matches!(
                    f.manager
                        .cached_entry(&path, vendor, stat.len(), modified_ms),
                    Some(CachedLocate::Located(_))
                ),
                "filtering must not erase located metadata"
            );
            assert_eq!(f.adapter.starts.load(Ordering::SeqCst), 0);
        }
    }
}

#[test]
fn provider_probes_match_only_scratch_directories_and_accept_temp_root_aliases() {
    let temp = std::env::temp_dir();
    assert!(is_provider_probe_cwd(
        &temp.join("cadre-probe-Ab12Cd").display().to_string()
    ));
    assert!(is_provider_probe_cwd(
        &temp
            .canonicalize()
            .unwrap()
            .join("cadre-probe-Ab12Cd")
            .display()
            .to_string()
    ));
    // Prompt enhancement's scratch directories (#1001) are the same kind of internal run.
    assert!(is_provider_probe_cwd(
        &temp.join("cadre-enhance-Zy98Xw").display().to_string()
    ));
    for path in [
        temp.join("cadre-enhance-my-project"),
        PathBuf::from("/workspace/cadre-enhance-Zy98Xw"),
        temp.join("cadre-probe-my-project"),
        temp.join("cadre-probe-"),
        temp.join("cadre-probe-Ab12Cd/src"),
        temp.join("projects/cadre-probe-Ab12Cd"),
        PathBuf::from("/workspace/cadre-probe-Ab12Cd"),
    ] {
        assert!(
            !is_provider_probe_cwd(&path.display().to_string()),
            "{path:?}"
        );
    }
}

fn claude_source(roots: &[&Path], adapter: Arc<CountingAdapter>) -> MirrorSource<TestTail> {
    MirrorSource {
        vendor: Vendor::Claude,
        roots: roots.iter().map(|r| r.to_path_buf()).collect(),
        index_watches: Vec::new(),
        locate: Arc::new(TestLocator {
            vendor: Vendor::Claude,
            title_calls: AtomicUsize::new(0),
            locate_calls: AtomicUsize::new(0),
        }),
        adapter,
    }
}

fn codex_source(roots: &[&Path], adapter: Arc<CountingAdapter>) -> MirrorSource<TestTail> {
    MirrorSource {
        vendor: Vendor::Codex,
        roots: roots.iter().map(|r| r.to_path_buf()).collect(),
        index_watches: Vec::new(),
        locate: Arc::new(TestLocator {
            vendor: Vendor::Codex,
            title_calls: AtomicUsize::new(0),
            locate_calls: AtomicUsize::new(0),
        }),
        adapter,
    }
}

/// [`claude_source`] with the locator handed in, so a test can read its `title_calls`.
fn claude_source_with(
    roots: &[&Path],
    adapter: Arc<CountingAdapter>,
    locate: Arc<TestLocator>,
) -> MirrorSource<TestTail> {
    MirrorSource {
        vendor: Vendor::Claude,
        roots: roots.iter().map(|r| r.to_path_buf()).collect(),
        index_watches: Vec::new(),
        locate,
        adapter,
    }
}

fn claude_locator() -> Arc<TestLocator> {
    Arc::new(TestLocator {
        vendor: Vendor::Claude,
        title_calls: AtomicUsize::new(0),
        locate_calls: AtomicUsize::new(0),
    })
}

/// A transcript whose last line names what the conversation is about, as [`TestLocator::title`]
/// reads it.
fn write_titled_transcript(root: &TempDir, session_id: &str, cwd: &str, title: &str) -> PathBuf {
    let path = write_transcript(root, session_id, cwd);
    append(&path, &format!(r#"{{"title":"{title}"}}"#));
    path
}

fn write_transcript(root: &TempDir, session_id: &str, cwd: &str) -> PathBuf {
    root.write(
        Path::new("encoded-cwd").join(format!("{session_id}.jsonl")),
        format!(r#"{{"type":"user","cwd":"{cwd}","sessionId":"{session_id}"}}"#) + "\n",
    )
}

fn write_rollout(root: &TempDir, id: &str, cwd: &str) -> PathBuf {
    root.write(
        Path::new("2026").join("06").join("08").join(format!(
            "rollout-2026-06-08T10-00-00-{id}.jsonl"
        )),
        format!(
            r#"{{"type":"session_meta","payload":{{"id":"{id}","cwd":"{cwd}","originator":"codex-tui"}}}}"#
        ) + "\n",
    )
}

fn append(path: &Path, line: &str) {
    use std::io::Write as _;
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    file.write_all(line.as_bytes()).unwrap();
    file.write_all(b"\n").unwrap();
}

/// Set a file's mtime. `utimes` in the TypeScript.
fn set_mtime(path: &Path, ms: i64) {
    let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    let ms = u64::try_from(ms).expect("post-epoch");
    file.set_modified(UNIX_EPOCH + Duration::from_millis(ms))
        .unwrap();
}

/// **new** — #998 §4, owner decision 2026-10-26. A mirror a live process holds is `running` for as
/// long as it is held, however quiet its transcript, and ends only once nothing holds it. Asserted
/// for both vendors, because the rule is about occupancy and must not depend on whose file it is.
#[tokio::test]
async fn an_occupied_mirror_stays_running_past_the_idle_window_for_both_vendors() {
    const ROLLOUT: &str = "019ea295-811a-7ec2-9e24-84a4b0ea0998";
    for vendor in [Vendor::Claude, Vendor::Codex] {
        let root = TempDir::new("cadre-disc");
        let id = match vendor {
            Vendor::Codex => {
                write_rollout(&root, ROLLOUT, "/x");
                ROLLOUT.to_string()
            }
            _ => {
                write_transcript(&root, "held-1", "/x");
                "held-1".to_string()
            }
        };
        let clock = Arc::new(Mutex::new(now_ms()));
        let read = Arc::clone(&clock);
        let f = build(
            |adapter| match vendor {
                Vendor::Codex => vec![codex_source(&[root.path()], adapter)],
                _ => vec![claude_source(&[root.path()], adapter)],
            },
            None,
            MirrorTuning {
                idle: Duration::from_millis(500),
                ..MirrorTuning::default()
            },
            Some(Arc::new(move || *read.lock().unwrap())),
        );
        f.discovery.scan_once().await;
        f.manager.occupied.lock().unwrap().insert(id.clone());

        // An hour of silence with a process holding it: still running.
        *clock.lock().unwrap() += 60 * 60 * 1000;
        f.discovery.check_idle();
        assert!(
            !f.manager.calls().contains(&format!("ended:{id}")),
            "{vendor:?}: a held mirror was ended by the idle window: {:?}",
            f.manager.calls()
        );

        // The process exits: the next pass ends it.
        f.manager.occupied.lock().unwrap().clear();
        f.discovery.check_idle();
        assert!(
            f.manager.calls().contains(&format!("ended:{id}")),
            "{vendor:?}: a mirror nothing holds stayed running: {:?}",
            f.manager.calls()
        );
    }
}

/// **new** — #998 §4. The other direction: a mirror that was already ended — adopted quiet, or ended
/// by the idle window before its process was seen — flips back to `running` when a live process is
/// found holding it, without waiting for the transcript to grow.
#[tokio::test]
async fn an_ended_mirror_a_process_holds_flips_back_to_running() {
    const ROLLOUT: &str = "019ea295-811a-7ec2-9e24-84a4b0ea1998";
    for vendor in [Vendor::Claude, Vendor::Codex] {
        let base = (now_ms() / 1000) * 1000;
        let root = TempDir::new("cadre-disc");
        let (path, id) = match vendor {
            Vendor::Codex => (write_rollout(&root, ROLLOUT, "/x"), ROLLOUT.to_string()),
            _ => (
                write_transcript(&root, "quiet-1", "/x"),
                "quiet-1".to_string(),
            ),
        };
        set_mtime(&path, base - 2 * 60 * 60 * 1000);
        let f = build(
            |adapter| match vendor {
                Vendor::Codex => vec![codex_source(&[root.path()], adapter)],
                _ => vec![claude_source(&[root.path()], adapter)],
            },
            None,
            MirrorTuning::default(),
            Some(fixed_clock(base)),
        );
        f.discovery.scan_once().await;
        assert_eq!(
            f.manager.registered.lock().unwrap()[0].status,
            MirrorStatus::Ended,
            "{vendor:?}: precondition, a quiet transcript is adopted ended"
        );

        f.manager.occupied.lock().unwrap().insert(id.clone());
        f.discovery.check_idle();
        assert!(
            f.manager.calls().contains(&format!("running:{id}")),
            "{vendor:?}: a held mirror stayed ended: {:?}",
            f.manager.calls()
        );
        // Held, it stays running on every later pass and is not flipped again.
        f.discovery.check_idle();
        let flips = f
            .manager
            .calls()
            .iter()
            .filter(|call| {
                call.ends_with(&format!(":{id}"))
                    && (call.starts_with("running:") || call.starts_with("ended:"))
            })
            .count();
        assert_eq!(flips, 1, "{vendor:?}: {:?}", f.manager.calls());
    }
}

fn fixed_clock(ms: i64) -> Clock {
    Arc::new(move || ms)
}

struct Fixture {
    discovery: Arc<MirrorDiscovery<TestTail>>,
    manager: Arc<RecordingManager>,
    adapter: Arc<CountingAdapter>,
}

fn build(
    sources: impl FnOnce(Arc<CountingAdapter>) -> Vec<MirrorSource<TestTail>>,
    binding_id: Option<&str>,
    tuning: MirrorTuning,
    now_ms: Option<Clock>,
) -> Fixture {
    build_scoped(sources, binding_id, tuning, now_ms, None)
}

/// [`build`], plus the publishing boundary. See `MirrorDiscoveryOptions::publish_scope`.
fn build_scoped(
    sources: impl FnOnce(Arc<CountingAdapter>) -> Vec<MirrorSource<TestTail>>,
    binding_id: Option<&str>,
    tuning: MirrorTuning,
    now_ms: Option<Clock>,
    publish_scope: Option<super::PublishScope>,
) -> Fixture {
    let manager = Arc::new(RecordingManager::default());
    let adapter = Arc::new(CountingAdapter::default());
    let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
        manager: Arc::clone(&manager) as Arc<dyn MirrorManager<TestTail>>,
        sources: sources(Arc::clone(&adapter)),
        machine_id: "local".into(),
        binding_id: binding_id.map(str::to_string),
        publish_scope,
        route: None,
        tuning,
        now_ms,
    }));
    Fixture {
        discovery,
        manager,
        adapter,
    }
}

/// [`build`], but over a manager the caller already holds.
///
/// The point is the `mirror_entry` cache: two `MirrorDiscovery`s over one manager is what a restart
/// looks like from discovery's side — fresh in-memory `tracked` and `rejected`, the same durable
/// answers underneath — and it is the only way to assert that the second one opens nothing.
fn build_with_manager(
    sources: impl FnOnce(Arc<CountingAdapter>) -> Vec<MirrorSource<TestTail>>,
    manager: Arc<RecordingManager>,
) -> Arc<MirrorDiscovery<TestTail>> {
    build_with_manager_tuned(sources, manager, MirrorTuning::default())
}

fn build_with_manager_tuned(
    sources: impl FnOnce(Arc<CountingAdapter>) -> Vec<MirrorSource<TestTail>>,
    manager: Arc<RecordingManager>,
    tuning: MirrorTuning,
) -> Arc<MirrorDiscovery<TestTail>> {
    let adapter = Arc::new(CountingAdapter::default());
    Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
        manager: manager as Arc<dyn MirrorManager<TestTail>>,
        sources: sources(adapter),
        machine_id: "local".into(),
        binding_id: None,
        publish_scope: None,
        route: None,
        tuning,
        now_ms: None,
    }))
}

// ── Cases ─────────────────────────────────────────────────────────────────────────────────────

/// **new** — issue #436. The roster arrives first and the titles follow it.
///
/// The order in `calls` is the whole assertion: `created:` for every row, *then* `title:`. A title
/// costs a read of the transcript body, and interleaving one per adoption would make each row wait on
/// the one before it — which over a corpus of hundreds is the difference between a list that fills
/// and a list that crawls.
#[tokio::test]
async fn a_conversation_is_listed_first_and_titled_second() {
    let root = TempDir::new("cadre-disc");
    write_titled_transcript(
        &root,
        "one",
        "/home/me/proj",
        "Replace SSH key on remote host",
    );
    write_titled_transcript(&root, "two", "/home/me/proj", "Migrate Perforce server");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;

    let calls = f.manager.calls();
    let created: Vec<&String> = calls.iter().filter(|c| c.starts_with("created:")).collect();
    let titles: Vec<&String> = calls.iter().filter(|c| c.starts_with("title:")).collect();
    assert_eq!(created.len(), 2, "{calls:?}");
    assert_eq!(titles.len(), 2, "{calls:?}");
    let last_created = calls
        .iter()
        .rposition(|c| c.starts_with("created:"))
        .unwrap();
    let first_title = calls.iter().position(|c| c.starts_with("title:")).unwrap();
    assert!(
        last_created < first_title,
        "every row is listed before any is titled: {calls:?}"
    );
    assert!(
        calls.contains(&"title:one:Replace SSH key on remote host".to_string()),
        "{calls:?}"
    );
}

/// **new** — issue #436, and the constraint #435 bought.
///
/// The boot pass must not read a transcript body. `adopt_recent` is what `start` awaits, so a title
/// derived inside it would be paid before the daemon answers its first `session.list` — which on a
/// cold corpus of 2,507 transcripts is what cost 28 seconds of blocked boot before the split existed.
#[tokio::test]
async fn the_boot_pass_lists_without_reading_a_single_transcript_body() {
    let root = TempDir::new("cadre-disc");
    write_titled_transcript(
        &root,
        "one",
        "/home/me/proj",
        "Replace SSH key on remote host",
    );
    let locate = claude_locator();
    let probe = Arc::clone(&locate);
    // The path rather than the `TempDir`: `build` drops the closure, so moving the guard in would
    // delete the tree before the first scan.
    let dir = root.path().to_path_buf();
    let f = build(
        move |adapter| vec![claude_source_with(&[&dir], adapter, locate)],
        None,
        MirrorTuning::default(),
        None,
    );

    f.discovery.adopt_recent(64).await;

    assert_eq!(
        f.manager.registered_ids(),
        vec!["one".to_string()],
        "the row is listed"
    );
    assert_eq!(
        probe.title_calls.load(Ordering::SeqCst),
        0,
        "the boot pass asked for a title, which is the read it exists not to pay"
    );
}

/// **new** — issue #436. `start` titles even when the boot slice adopted everything.
///
/// The `swept == Some(0)` branch used to skip the hydrate task entirely, which was right while the
/// task only had adoption left to do. With titles on it, skipping it means a machine holding fewer
/// conversations than `initialAdopt` keeps the folder name on every row for the life of the daemon —
/// and that is *every* machine with a modest history, so the bug would have been the common case.
#[tokio::test]
async fn a_machine_smaller_than_the_boot_slice_is_still_titled() {
    let root = TempDir::new("cadre-disc");
    write_titled_transcript(&root, "one", "/home/me/proj", "Audit the key grants");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );

    f.discovery.start().await;
    // Synchronous, before the spawned hydrate can run: the boot pass adopted everything and titled
    // nothing, which is the state this asserts the hydrate rescues.
    assert!(
        !f.manager.calls().iter().any(|c| c.starts_with("title:")),
        "{:?}",
        f.manager.calls()
    );

    let titled = await_call(&f.manager, "title:one:Audit the key grants").await;
    f.discovery.stop();
    assert!(
        titled,
        "the hydrate never titled the one conversation there was: {:?}",
        f.manager.calls()
    );
}

/// **new** — issue #436. A title is derived once, and again only when the transcript grows.
///
/// Both halves matter. Re-deriving on every 15-second rescan would re-read the tail of every
/// transcript on the disk for ever; *not* re-deriving on growth would freeze a live conversation's
/// title at whatever it was called two minutes in, and Claude rewrites its `ai-title` precisely
/// because the first answer stops being the right one.
#[tokio::test]
async fn a_title_is_derived_once_until_the_transcript_grows() {
    let root = TempDir::new("cadre-disc");
    let path = write_titled_transcript(&root, "one", "/home/me/proj", "Look at the log");
    let locate = claude_locator();
    let probe = Arc::clone(&locate);
    // The path rather than the `TempDir`: `build` drops the closure, so moving the guard in would
    // delete the tree before the first scan.
    let dir = root.path().to_path_buf();
    let f = build(
        move |adapter| vec![claude_source_with(&[&dir], adapter, locate)],
        None,
        MirrorTuning::default(),
        None,
    );

    f.discovery.scan_once().await;
    f.discovery.scan_once().await;
    assert_eq!(
        probe.title_calls.load(Ordering::SeqCst),
        1,
        "an unchanged file is not re-read"
    );

    append(&path, r#"{"title":"Replace SSH key on remote host"}"#);
    f.discovery.scan_once().await;
    assert_eq!(
        probe.title_calls.load(Ordering::SeqCst),
        2,
        "growth re-derives"
    );
    assert!(
        f.manager
            .calls()
            .contains(&"title:one:Replace SSH key on remote host".to_string()),
        "{:?}",
        f.manager.calls()
    );
}

/// **new** — issue #436. A conversation the locator can say nothing about is left alone.
///
/// `mark_title` is never called, so the summary keeps the folder name it was registered with. The
/// alternative — marking it with something — is what "Untitled session" repeated three hundred times
/// looks like from the other side.
#[tokio::test]
async fn a_conversation_with_no_derivable_title_is_not_marked() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "one", "/home/me/proj");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    assert!(
        !f.manager.calls().iter().any(|c| c.starts_with("title:")),
        "{:?}",
        f.manager.calls()
    );
}

/// Wait up to a second for `call` to show up. The hydrate runs on a spawned task, so the alternative
/// is a fixed sleep, which is either flaky or slow.
async fn await_call(manager: &RecordingManager, call: &str) -> bool {
    for _ in 0..200 {
        if manager.calls().iter().any(|held| held == call) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    false
}

/// `dead`, not read-only: discovery registers a *conversation*, and what may be done with it
/// follows from whether anything can be seen running it — which nothing here can.
#[tokio::test]
async fn an_unreadable_root_retires_nothing() {
    // The dangerous half of the retirement rule. A root this process cannot enumerate yields no
    // paths, and treating that as "every mirror under it is gone" would let one permission error or an
    // unmounted home wipe the roster. Simulated by removing the root itself, which is what an
    // unmounted or renamed home looks like to `read_dir`. (Raised by an independent review.)
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "survivor-1", "/home/me/proj");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager.registered.lock().unwrap().len(),
        1,
        "adopted first"
    );

    std::fs::remove_dir_all(root.path()).expect("take the whole root away");
    f.discovery.scan_once().await;

    let calls = f.manager.calls.lock().unwrap().clone();
    assert!(
        !calls.iter().any(|call| call.starts_with("dropped:")),
        "an unreadable root must retire nothing: {calls:?}"
    );
}

#[tokio::test]
async fn a_mirror_whose_transcript_is_deleted_is_retired() {
    // Measured on a real machine: a mirrored session whose transcript was deleted stayed in
    // `cadre ps` across every later sweep. `drop_mirror` existed and only `make_room` called it, so
    // nothing retired a session whose file had gone — the roster grew and never shrank.
    let root = TempDir::new("cadre-disc");
    let doomed = write_transcript(&root, "gone-1", "/home/me/proj");
    write_transcript(&root, "stays-1", "/home/me/other");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager.registered.lock().unwrap().len(),
        2,
        "both adopted first"
    );

    std::fs::remove_file(&doomed).expect("delete the transcript");
    f.discovery.scan_once().await;

    let calls = f.manager.calls.lock().unwrap().clone();
    assert!(
        calls.iter().any(|call| call == "dropped:gone-1"),
        "the session whose file is gone must be retired: {calls:?}"
    );
    assert!(
        !calls.iter().any(|call| call == "dropped:stays-1"),
        "and only that one: {calls:?}"
    );

    // Retired for good: a later sweep must not keep re-dropping it, which would emit `ended` on
    // every sweep for the rest of the daemon's life.
    f.discovery.scan_once().await;
    let after = f.manager.calls.lock().unwrap().clone();
    assert_eq!(
        after
            .iter()
            .filter(|call| *call == "dropped:gone-1")
            .count(),
        1,
        "dropped once, not once per sweep: {after:?}"
    );
}

#[tokio::test]
async fn adopts_a_fresh_transcript_with_no_binding() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "abc-1", "/home/me/proj");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;

    let registered = f.manager.registered.lock().unwrap();
    assert_eq!(registered.len(), 1);
    assert_eq!(registered[0].session_id, "abc-1");
    assert_eq!(registered[0].vendor, Vendor::Claude);
    assert_eq!(registered[0].cwd, "/home/me/proj");
    // And no binding, because nothing of CADRE's is executing it.
    assert_eq!(registered[0].binding_id, None);
}

/// **#1476, discovery's half.** A transcript one of the daemon's own chats wrote is offered to
/// the manager to file under that chat, and not listed; one CADRE's host started that nothing
/// claims is offered for re-linking to the chat an older daemon lost, and still listed — after a
/// restart it is that chat's only row. A transcript a person started is offered to neither.
#[tokio::test]
async fn offers_cadres_own_transcripts_to_the_repair_and_nobody_elses() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "human-1", "/home/me/proj");
    for id in ["ours-1", "minted-1"] {
        root.write(
            Path::new("encoded-cwd").join(format!("{id}.jsonl")),
            format!(
                r#"{{"type":"user","cwd":"/home/me/wt","sessionId":"{id}","entrypoint":"sdk-rs"}}"#
            ) + "\n",
        );
    }
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.manager.claimed.lock().unwrap().insert("ours-1".into());
    f.discovery.scan_once().await;

    let mut attached = f.manager.attached.lock().unwrap().clone();
    attached.sort();
    // Whether the file's creation time is on record depends on the filesystem, so the orphan's
    // entry is matched on its prefix.
    assert_eq!(attached.len(), 2, "{attached:?}");
    assert_eq!(attached[0], "claimed:ours-1:local");
    assert!(
        attached[1].starts_with("orphan:minted-1:local:"),
        "{attached:?}"
    );
    let mut listed = f.manager.registered_ids();
    listed.sort();
    assert_eq!(listed, vec!["human-1".to_string(), "minted-1".to_string()]);
}

#[tokio::test]
async fn tags_discovered_mirrors_to_the_configured_binding() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "bound-1", "/home/me/proj");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Some("b1"),
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager.registered.lock().unwrap()[0]
            .binding_id
            .as_deref(),
        Some("b1")
    );
}

#[tokio::test]
async fn adopts_the_same_transcript_path_only_once() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "once-1", "/home/me/proj");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    f.discovery.scan_once().await;
    assert_eq!(f.manager.registered_ids(), vec!["once-1".to_string()]);
}

#[tokio::test]
async fn discovers_a_codex_rollout_via_a_codex_source() {
    let root = TempDir::new("cadre-disc");
    const ULID: &str = "019ea295-811a-7ec2-9e24-84a4b0ea5698";
    write_rollout(&root, ULID, "/home/me/proj");
    let f = build(
        |adapter| vec![codex_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    let registered = f.manager.registered.lock().unwrap();
    assert_eq!(registered[0].session_id, ULID);
    assert_eq!(registered[0].vendor, Vendor::Codex);
    assert_eq!(registered[0].cwd, "/home/me/proj");
}

/// **A conversation the user had is a conversation they can open, however long ago they had it.**
///
/// Reported as "I have opened far more sessions, but only a few of them are shown". Discovery only
/// adopted transcripts modified in the last 24 hours, which on the reporter's machine listed 6 of
/// the 323 conversations in one project and said nothing at all about the other 317. The window was
/// a *cost* bound -- the design that introduced it calls the discovery set "live + recently-modified
/// transcripts", and the footprint it was protecting was the eager `adapter.start()` that design D1
/// deleted -- so with the cost gone there is nothing left for it to buy.
///
/// Two days old here because that is comfortably outside the window that used to apply; the point is
/// that no age is refused, not that this particular one is allowed.
#[tokio::test]
async fn a_transcript_older_than_a_day_is_still_adopted() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "old-1", "/x");
    let now = now_ms();
    set_mtime(&path, now - 48 * 60 * 60 * 1000);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(now)),
    );
    f.discovery.scan_once().await;
    let registered = f.manager.registered.lock().unwrap();
    assert_eq!(
        registered
            .iter()
            .map(|m| m.session_id.clone())
            .collect::<Vec<_>>(),
        vec!["old-1".to_string()],
        "a two-day-old transcript was not adopted: the freshness window is back"
    );
}

/// A very old one, to say plainly that there is no window rather than a longer one.
#[tokio::test]
async fn a_transcript_from_last_year_is_still_adopted() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "ancient-1", "/x");
    let now = now_ms();
    set_mtime(&path, now - 400 * 24 * 60 * 60 * 1000);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(now)),
    );
    f.discovery.scan_once().await;
    assert_eq!(f.manager.registered.lock().unwrap().len(), 1);
}

/// The knob still works, because `~/.cadre/config.json`'s `mirror.freshnessHours` is a file people
/// already have and somebody who wrote a number into it meant it.
#[tokio::test]
async fn a_configured_freshness_window_still_refuses_an_older_transcript() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "old-1", "/x");
    let now = now_ms();
    set_mtime(&path, now - 48 * 60 * 60 * 1000);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            freshness: Some(Duration::from_secs(60 * 60 * 24)),
            ..MirrorTuning::default()
        },
        Some(fixed_clock(now)),
    );
    f.discovery.scan_once().await;
    assert!(f.manager.calls().is_empty(), "{:?}", f.manager.calls());
}

/// **The listed set is not capped either.** 200 was the old ceiling, and with the freshness window
/// gone it would have become the binding constraint immediately -- a silent truncation on any
/// machine with more history than that.
#[tokio::test]
async fn more_transcripts_than_the_old_listed_cap_are_all_listed() {
    let root = TempDir::new("cadre-disc");
    let now = now_ms();
    // One more than the cap that used to ship, so a reinstated `DEFAULT_MAX_LISTED_MIRRORS` fails
    // here rather than only on a machine large enough to notice.
    for index in 0..201 {
        write_transcript(&root, &format!("s-{index:04}"), "/x");
    }
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(now)),
    );
    f.discovery.scan_once().await;
    assert_eq!(f.manager.registered.lock().unwrap().len(), 201);
    assert!(
        !f.manager
            .calls()
            .iter()
            .any(|call| call.starts_with("drop")),
        "something was evicted to make room: {:?}",
        f.manager.calls()
    );
}

/// **new** — a transcript with nothing to derive a title from still reports a verdict.
///
/// A client hides a discovered row until the daemon has decided what to call it, so that the row
/// never appears named after its folder and then renamed under the reader's eye. That hiding is only
/// safe if every row is decided: a transcript with neither a vendor title nor a human turn has no
/// title and never will, and if the daemon simply said nothing the row would stay hidden for the
/// life of the daemon — the one conversation nobody could ever see.
///
/// Reported **once**, on the first read. It still has nothing to be called each time it grows, and
/// saying so again answers a question nobody is still asking.
#[tokio::test]
async fn reports_a_verdict_for_a_transcript_with_no_title_to_derive() {
    let root = TempDir::new("cadre-disc");
    // `write_transcript` writes a record with no `title` field, which is what `TestLocator::title`
    // reads — so this transcript is genuinely underivable rather than merely unread.
    let path = write_transcript(&root, "nameless-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    f.discovery.derive_titles().await;

    assert!(
        f.manager
            .calls()
            .contains(&"untitled:nameless-1".to_string()),
        "the derivation found nothing and said nothing, so the row waits for ever: {:?}",
        f.manager.calls()
    );
    assert!(
        !f.manager
            .calls()
            .iter()
            .any(|c| c.starts_with("title:nameless-1")),
        "a title was invented for a transcript that has none: {:?}",
        f.manager.calls()
    );

    // It grows, is re-read, and still has nothing to be called. The verdict is not repeated.
    append(
        &path,
        r#"{"type":"user","cwd":"/x","sessionId":"nameless-1"}"#,
    );
    f.discovery.scan_once().await;
    f.discovery.derive_titles().await;
    assert_eq!(
        f.manager
            .calls()
            .iter()
            .filter(|c| c.as_str() == "untitled:nameless-1")
            .count(),
        1,
        "the verdict was repeated on growth: {:?}",
        f.manager.calls()
    );
}

/// **new** — a tailer that has stopped reading a transcript that is still being written is rebuilt.
///
/// The reported defect: a mirror stops showing new output, and reopening the session does not help
/// either. Reopening cannot help, because `session.attach` materialises a tailer only for a mirror
/// that is *deferred* — one that is already live is left exactly as it is, working or not.
///
/// Every mechanism that could explain the stall was tested and none reproduced it: a line appended
/// after an attach arrives, an evicted mirror that is reopened resumes, a replay of 1,278 real
/// transcripts through the thread reconstructor drops nothing, and a freshly started daemon
/// delivers 264 events for the conversation an hours-old one delivers 2 for. So this watches the
/// invariant instead of the mechanism: a tailer on a file that is growing must make progress. Two
/// consecutive sweeps that find its offset frozen beside a larger file rebuild it.
#[tokio::test]
async fn rebuilds_a_tailer_that_stopped_reading_a_growing_transcript() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "stalled-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;
    assert_eq!(f.manager.registered_ids(), vec!["stalled-1".to_string()]);

    // A tailer exists and claims to have read the opening line, and never moves again.
    f.manager
        .offsets
        .lock()
        .unwrap()
        .insert("stalled-1".to_string(), 10);

    // The first growth is the one that learns the offset; there is nothing to compare it against
    // yet, so it cannot be a strike.
    append(
        &path,
        r#"{"type":"user","cwd":"/x","sessionId":"stalled-1"}"#,
    );
    f.discovery.scan_once().await;
    assert!(
        !f.manager
            .calls()
            .iter()
            .any(|c| c.starts_with("remirrored:")),
        "rebuilt on the first observation, with no previous offset to call it frozen against"
    );

    // Strike one.
    append(
        &path,
        r#"{"type":"user","cwd":"/x","sessionId":"stalled-1"}"#,
    );
    f.discovery.scan_once().await;
    assert!(
        !f.manager
            .calls()
            .iter()
            .any(|c| c.starts_with("remirrored:")),
        "rebuilt on one strike; a single sweep can land mid-read of a large append"
    );

    // Strike two.
    append(
        &path,
        r#"{"type":"user","cwd":"/x","sessionId":"stalled-1"}"#,
    );
    f.discovery.scan_once().await;
    assert!(
        f.manager
            .calls()
            .contains(&"remirrored:stalled-1".to_string()),
        "the tailer was left stopped on a transcript that grew three times: {:?}",
        f.manager.calls()
    );
}

/// **new** — the other half, and the one that decides whether the watchdog is safe to arm.
///
/// A rebuild is cheap but not free, and a watchdog that fires on a *healthy* tailer would restart
/// every mirror on the machine every fifteen seconds. Neither half of the signature means anything
/// alone: an idle conversation has a frozen offset beside a still file, and a busy one has a moving
/// offset beside a growing file. Only frozen-beside-growing is a stall.
#[tokio::test]
async fn leaves_a_tailer_that_is_keeping_up_alone() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "healthy-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery.scan_once().await;

    for round in 0..4 {
        append(
            &path,
            r#"{"type":"user","cwd":"/x","sessionId":"healthy-1"}"#,
        );
        // Reading along with the file, as a tailer that is working does.
        let read_to = std::fs::metadata(&path).unwrap().len();
        f.manager
            .offsets
            .lock()
            .unwrap()
            .insert("healthy-1".to_string(), read_to);
        f.discovery.scan_once().await;
        assert!(
            !f.manager
                .calls()
                .iter()
                .any(|c| c.starts_with("remirrored:")),
            "round {round}: rebuilt a tailer that was keeping up: {:?}",
            f.manager.calls()
        );
    }

    // And a mirror with no tailer at all is not a stalled one: a deferred mirror reads nothing by
    // design, which is the state most mirrors on a real machine are in.
    f.manager.offsets.lock().unwrap().remove("healthy-1");
    for _ in 0..3 {
        append(
            &path,
            r#"{"type":"user","cwd":"/x","sessionId":"healthy-1"}"#,
        );
        f.discovery.scan_once().await;
    }
    assert!(
        !f.manager
            .calls()
            .iter()
            .any(|c| c.starts_with("remirrored:")),
        "rebuilt a mirror that has no tailer to rebuild: {:?}",
        f.manager.calls()
    );
}

/// The roster's answer to "when was this last worked on". `startedAt` is only when this daemon
/// first saw the file, which for a session a human has been in for hours is off by hours.
#[tokio::test]
async fn dates_a_mirror_from_its_transcript_mtime_and_advances_it_as_the_file_grows() {
    // Whole seconds. The TypeScript version of this test learned the hard way that `utimes`
    // hands the kernel a float number of seconds and ext4 stores .100 as 33.099999997; whole
    // seconds are exact everywhere, and what this is about is ordering, not sub-second fidelity.
    let base = (now_ms() / 1000) * 1000;
    let seconds_ago = |n: i64| base - n * 1000;

    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "mtime-1", "/x");
    let an_hour_ago = seconds_ago(60 * 60);
    set_mtime(&path, an_hour_ago);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager.registered.lock().unwrap()[0].modified_at,
        iso_8601(an_hour_ago)
    );

    let a_minute_ago = seconds_ago(60);
    append(&path, r#"{"type":"user","cwd":"/x","sessionId":"mtime-1"}"#);
    set_mtime(&path, a_minute_ago);
    f.discovery.scan_once().await;
    // `contains` rather than `last`, and the difference is a consequence of registering the status
    // from the mtime instead of hardcoding `running`. This transcript was an hour stale when it was
    // adopted, so it entered the roster ended; the append above is the first growth anybody has
    // seen, so a `running:` flip legitimately follows the re-dating and is now the last call. What
    // this test is about is the *date*, and that assertion is unchanged.
    assert!(
        f.manager
            .calls()
            .contains(&format!("modified:mtime-1:{}", iso_8601(a_minute_ago))),
        "{:?}",
        f.manager.calls()
    );

    // A rewrite that *changes* the file is still work even when it makes it smaller — a
    // compaction moved real content, and the row should follow it. What is no longer work is a
    // touch that moves no bytes at all; that has its own case, in
    // `a_touch_that_adds_no_content_does_not_re_date_a_conversation`, and this assertion used to
    // claim the opposite.
    let half_a_minute_ago = seconds_ago(30);
    std::fs::write(
        &path,
        "{\"type\":\"user\",\"cwd\":\"/x\",\"sessionId\":\"mtime-1\"}\n",
    )
    .unwrap();
    set_mtime(&path, half_a_minute_ago);
    f.discovery.scan_once().await;
    assert!(
        f.manager
            .calls()
            .contains(&format!("modified:mtime-1:{}", iso_8601(half_a_minute_ago))),
        "a compaction that shrank the transcript did not re-date the row: {:?}",
        f.manager.calls()
    );

    // …and a timestamp that goes backwards (a restore, a clock correction) must not walk the row
    // back.
    let before = f.manager.calls();
    set_mtime(&path, seconds_ago(60 * 10));
    f.discovery.scan_once().await;
    assert_eq!(f.manager.calls(), before, "an mtime went backwards");
}

/// **new.** An mtime that moves with no content behind it is not work.
///
/// A `claude` process that is alive but idle rewrites its transcript on an **hourly timer,
/// adding nothing**. Measured on the machine this was reported from: pid 127664, alive 10.22 h,
/// its transcript's mtime is exactly `creation + 10 h`; pid 163056, alive 9.31 h, exactly
/// `creation + 9 h`; 23 of 1,337 transcripts sit within a second of a whole-hour offset where
/// chance predicts 0.74, and the sub-second drift grows linearly with the offset — a timer, not a
/// coincidence. For the conversation in the report the newest *record* is 15:41:31Z while the file
/// was stamped 20:00:18Z, four hours and nineteen minutes later.
///
/// The mtime is therefore not a witness for "when was this last worked on". Taking it as one
/// re-dated a conversation that had been finished for hours to "5 minutes ago" and, because
/// `check_idle`'s `untouched` arm reads the same field, brought its dot back to green for five
/// minutes out of every hour.
///
/// The file's **size** is the witness that survives contact with this: the touch changes the
/// timestamp and nothing else.
#[tokio::test]
async fn a_touch_that_adds_no_content_does_not_re_date_a_conversation() {
    let base = (now_ms() / 1000) * 1000;
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "touched-1", "/x");
    set_mtime(&path, base - 20 * 60 * 60 * 1000);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;
    let before = f.manager.calls();

    // Exactly what the hourly rewrite does: the timestamp moves, the bytes do not.
    set_mtime(&path, base);
    f.discovery.scan_once().await;

    assert_eq!(
        f.manager.calls(),
        before,
        "a transcript nobody had written to was re-dated by a bare mtime bump"
    );
}

#[tokio::test]
async fn flips_a_mirror_to_ended_after_the_idle_window_with_no_growth() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "idle-1", "/x");
    let clock = Arc::new(Mutex::new(1000i64));
    let read = Arc::clone(&clock);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            idle: Duration::from_millis(500),
            ..MirrorTuning::default()
        },
        Some(Arc::new(move || *read.lock().unwrap())),
    );
    f.discovery.scan_once().await;
    *clock.lock().unwrap() = 2000; // advance past idle since last activity
    f.discovery.check_idle();
    assert!(
        f.manager.calls().contains(&"ended:idle-1".to_string()),
        "{:?}",
        f.manager.calls()
    );
}

#[tokio::test]
async fn ends_a_mirror_whose_transcript_was_last_written_before_the_idle_window() {
    let base = (now_ms() / 1000) * 1000;
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "stale-1", "/x");
    // Inside the 24 h freshness window, so it is still worth mirroring, but untouched for far
    // longer than the idle window. This is what *every* transcript looks like to a daemon that
    // has just started, which is why it was worth fixing: a restart reported a whole roster of
    // long-finished sessions as `running` until the idle window elapsed from the restart.
    set_mtime(&path, base - 20 * 60 * 60 * 1000);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;
    f.discovery.check_idle();

    // **The assertion is the answer, not the call that used to carry it.** This used to look for
    // an `ended:stale-1` flip, because registration hardcoded `running` and the sweep was the only
    // thing that could correct it. Now `visit` reads the same mtime and registers the row ended, so
    // there is no flip left to observe — `check_idle` skips an entry that is already ended, by
    // design, and asserting on the flip would be asserting that the bug is still there.
    //
    // So this pins the outcome from both ends: the roster says ended, and nothing ever said running.
    let registered = f.manager.registered.lock().unwrap();
    let mirror = registered
        .iter()
        .find(|m| m.session_id == "stale-1")
        .expect("the transcript was adopted");
    assert_eq!(
        mirror.status,
        MirrorStatus::Ended,
        "a transcript nobody had touched for 20 h was listed as running"
    );
    assert!(
        !f.manager.calls().contains(&"running:stale-1".to_string()),
        "the row was published live at some point: {:?}",
        f.manager.calls()
    );
}

#[tokio::test]
async fn never_dates_a_mirror_later_than_its_own_last_write() {
    // A transcript written now and then back-dated is what a *copy* or a restore looks like: the
    // file was created moments ago and its mtime is older. `startedAt` must not come out after
    // `modifiedAt` — a session last written before it began is the same impossible record this
    // whole change is about, just inverted.
    let base = (now_ms() / 1000) * 1000;
    let long_ago = base - 20 * 60 * 60 * 1000;

    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "copied-1", "/x");
    set_mtime(&path, long_ago);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    // The stat is supplied rather than taken from the file on purpose. `Metadata::created()`
    // returns `Unsupported` on some filesystems, and a test that only checks the clamp when the
    // host happens to report a birth time passes vacuously everywhere else — which is most of the
    // ways CI differs from this machine.
    let source = &f.discovery.opts.sources[0];
    let info = StatInfo {
        size: std::fs::metadata(&path).unwrap().len(),
        modified_ms: long_ago,
        created_ms: Some(base),
    };
    f.discovery.adopt(source, &path, &info, base).await;

    let registered = f.manager.registered.lock().unwrap();
    let mirror = &registered[0];
    assert_eq!(mirror.modified_at, iso_8601(long_ago));
    assert_eq!(
        mirror.started_at.as_deref(),
        Some(iso_8601(long_ago).as_str()),
        "a birth time later than the last write must be clamped to it"
    );
}

#[tokio::test]
async fn keeps_a_mirror_running_once_it_has_grown_however_stale_its_mtime_reads() {
    // The mtime is only a stand-in for "when was this last worked on", and a weaker one than
    // watching the file grow. Once growth has been seen the stale-mtime rule must not fire, or a
    // stat whose mtime trailed its own size would end a session the daemon is actively following
    // — and, because growth flips an ended mirror back, end it again on every sweep.
    let base = (now_ms() / 1000) * 1000;
    let stale = base - 20 * 60 * 60 * 1000;

    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "grew-1", "/x");
    set_mtime(&path, stale);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;

    // Grow the file but hold its mtime where it was. The monotonic guard in `visit` keeps
    // `modified_ms` at the older value, so this is the mtime-trails-size case exactly.
    append(&path, r#"{"type":"user","cwd":"/x","sessionId":"grew-1"}"#);
    set_mtime(&path, stale);
    f.discovery.scan_once().await;
    f.discovery.check_idle();

    assert!(
        !f.manager.calls().contains(&"ended:grew-1".to_string()),
        "a mirror the daemon had just watched grow was ended on its mtime: {:?}",
        f.manager.calls()
    );
}

#[tokio::test]
async fn does_not_mirror_a_transcript_whose_stem_is_a_claimed_app_managed_id() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "owned-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.manager.claimed.lock().unwrap().insert("owned-1".into());
    f.discovery.scan_once().await;
    assert!(f.manager.registered_ids().is_empty());
    // Proves discovery short-circuited before tracking, not merely that the manager deduped.
    assert_eq!(f.discovery.tracked_len(), 0);
}

/// The same exemption, on a transcript **the freshness window used to hide** (#401).
///
/// Removing the window widened the set discovery walks from a day of transcripts to all of them, so
/// the claim now has to hold for files it was never previously offered. It arises for real whenever
/// a conversation CADRE spawned goes quiet for a day and the daemon keeps running -- under the old
/// rule the sweep stopped looking at it, and the exemption was never what protected it.
///
/// **The unclaimed sibling is the whole test.** Without it, "nothing was registered" is satisfied by
/// a sweep that never looked at a month-old file at all, which is exactly what the old code did --
/// so the assertion would hold for a reason that has nothing to do with the claim. The sibling is
/// the same age in the same root, so it can only be adopted if the walk got there; the two together
/// say the claim, and not the age, is what refused the first one. (Raised by an independent review,
/// which was right that the single-file form proved nothing.)
#[tokio::test]
async fn a_claimed_id_is_exempt_even_on_a_transcript_the_old_window_would_have_hidden() {
    let root = TempDir::new("cadre-disc");
    let now = now_ms();
    let month_ago = now - 30 * 24 * 60 * 60 * 1000;
    set_mtime(&write_transcript(&root, "owned-old-1", "/x"), month_ago);
    set_mtime(&write_transcript(&root, "unowned-old-1", "/x"), month_ago);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(now)),
    );
    f.manager
        .claimed
        .lock()
        .unwrap()
        .insert("owned-old-1".into());
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager.registered_ids(),
        vec!["unowned-old-1".to_string()],
        "the claimed month-old transcript was adopted as a second row, or the sweep never reached \
         either of them"
    );
    // Tracking, not just registration: a claimed path must short-circuit before it is tracked, and
    // the sibling proves the count of one is a real filter rather than an empty walk.
    assert_eq!(f.discovery.tracked_len(), 1);
}

#[tokio::test]
async fn flips_an_ended_mirror_back_to_running_when_its_file_grows_again() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "regrow-1", "/x");
    let clock = Arc::new(Mutex::new(1000i64));
    let read = Arc::clone(&clock);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            idle: Duration::from_millis(500),
            ..MirrorTuning::default()
        },
        Some(Arc::new(move || *read.lock().unwrap())),
    );
    f.discovery.scan_once().await; // adopt
    *clock.lock().unwrap() = 2000;
    f.discovery.check_idle(); // -> ended
    append(
        &path,
        r#"{"type":"user","cwd":"/x","sessionId":"regrow-1"}"#,
    );
    *clock.lock().unwrap() = 2500;
    f.discovery.scan_once().await; // growth -> running

    // `untitled:` alongside `modified:`: this fixture's transcript has no title to derive, so the
    // derivation reports that once. It is a fact about the *name*, and this test is about the
    // status flips — the same reason `modified:` was already filtered out.
    let statuses: Vec<String> = f
        .manager
        .calls()
        .into_iter()
        .filter(|call| !call.starts_with("modified:") && !call.starts_with("untitled:"))
        .collect();
    assert_eq!(
        statuses,
        vec![
            "created:regrow-1".to_string(),
            "ended:regrow-1".to_string(),
            "running:regrow-1".to_string()
        ]
    );
}

/// Design D1, and the reason the 417 MB of `2026-08-06-mirror-indexing-footprint-design.md` §2.1
/// is not allocated here: discovery registers a summary and hands over a factory. Nothing starts.
#[tokio::test]
async fn registers_a_fresh_transcript_without_starting_a_tailer() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "defer-1", "/home/me/proj");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            poll: Duration::from_millis(5),
            ..MirrorTuning::default()
        },
        None,
    );
    f.discovery.scan_once().await;
    assert_eq!(f.manager.registered_ids(), vec!["defer-1".to_string()]);
    assert_eq!(
        f.adapter.starts.load(Ordering::SeqCst),
        0,
        "discovery started a tailer"
    );
}

/// **new** — the factory the manager is handed has to reach the right file with the right
/// arguments, and has to pass `startOffset` through on re-materialisation. The TypeScript
/// asserts this indirectly, through a real manager and an attach.
#[tokio::test]
async fn the_deferred_factory_starts_the_right_transcript_when_the_manager_runs_it() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "mat-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            poll: Duration::from_millis(5),
            ..MirrorTuning::default()
        },
        None,
    );
    f.discovery.scan_once().await;

    let factory = Arc::clone(&f.manager.registered.lock().unwrap()[0].factory);
    factory(None).await.expect("tail");
    factory(Some(4242)).await.expect("tail");

    let args = f.adapter.args.lock().unwrap();
    assert_eq!(args.len(), 2);
    assert_eq!(args[0].transcript_path, path);
    assert_eq!(args[0].cwd, "/x");
    assert_eq!(args[0].poll, Duration::from_millis(5));
    assert_eq!(args[0].start_offset, None);
    assert_eq!(args[1].start_offset, Some(4242));
}

#[tokio::test]
async fn drops_the_least_recently_active_summary_at_max_listed_mirrors() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "old-list", "/x");
    let clock = Arc::new(Mutex::new(1000i64));
    let read = Arc::clone(&clock);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            max_listed_mirrors: Some(1),
            ..MirrorTuning::default()
        },
        Some(Arc::new(move || *read.lock().unwrap())),
    );
    f.discovery.scan_once().await;
    assert_eq!(f.manager.registered_ids(), vec!["old-list".to_string()]);

    *clock.lock().unwrap() = 2000;
    write_transcript(&root, "new-list", "/x");
    f.discovery.scan_once().await;

    let lifecycle: Vec<String> = f
        .manager
        .calls()
        .into_iter()
        .filter(|call| call.starts_with("created:") || call.starts_with("dropped:"))
        .collect();
    assert_eq!(
        lifecycle,
        vec![
            "created:old-list".to_string(),
            "dropped:old-list".to_string(),
            "created:new-list".to_string()
        ]
    );
}

/// The cap is one budget for the whole daemon, not one per source. A per-source cap would
/// multiply by the number of vendors, and a third vendor root is one array entry away.
#[tokio::test]
async fn keeps_the_listed_cap_global_across_sources() {
    let claude_root = TempDir::new("cadre-disc");
    let codex_root = TempDir::new("cadre-disc");
    write_transcript(&claude_root, "g-1", "/x");
    write_transcript(&claude_root, "g-2", "/x");
    write_rollout(&codex_root, "019ea295-811a-7ec2-9e24-84a4b0ea1111", "/y");
    write_rollout(&codex_root, "019ea295-811a-7ec2-9e24-84a4b0ea2222", "/y");
    let claude_path = claude_root.path().to_path_buf();
    let codex_path = codex_root.path().to_path_buf();
    let f = build(
        move |adapter| {
            vec![
                claude_source(&[&claude_path], Arc::clone(&adapter)),
                codex_source(&[&codex_path], adapter),
            ]
        },
        None,
        MirrorTuning {
            max_listed_mirrors: Some(2),
            ..MirrorTuning::default()
        },
        Some(fixed_clock(1000)),
    );
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager.registered_ids().len(),
        2,
        "2 in total, not 2 per source"
    );
}

#[tokio::test]
async fn scan_paths_handles_only_the_reported_paths_not_the_whole_root() {
    let root = TempDir::new("cadre-disc");
    let changed = write_transcript(&root, "seen-1", "/x");
    write_transcript(&root, "unseen-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery
        .scan_paths([changed, root.join("not-a-source-of-ours.jsonl")])
        .await;
    assert_eq!(f.manager.registered_ids(), vec!["seen-1".to_string()]);
}

/// **new** — the guard `scanOnce` opens with, tested directly.
///
/// Broken deliberately (`store(true)` + always `Some`) and the case below it stayed green, which
/// is how this one came to exist: overlapping scans do not double-adopt *anyway*, because `adopt`
/// re-checks `tracked` under the lock after `locate()`. The guard's real job is the one asserted
/// here and in [`a_watcher_flush_defers_to_a_sweep_in_flight`] — one sweep at a time, and a flush
/// that finds one running re-queues rather than interleaves.
#[test]
fn the_scan_guard_admits_one_holder_at_a_time() {
    let flag = std::sync::atomic::AtomicBool::new(false);
    let first = ScanGuard::acquire(&flag).expect("the first scan");
    assert!(
        ScanGuard::acquire(&flag).is_none(),
        "two sweeps ran at once"
    );
    drop(first);
    assert!(
        ScanGuard::acquire(&flag).is_some(),
        "the guard stayed stuck after a sweep finished"
    );
}

/// **new** — "a sweep in flight covers these paths, but it may already have passed them: keep
/// them queued and retry once it finishes." A flush that dropped the queue instead would lose
/// exactly the wakeups a busy transcript generates.
#[tokio::test]
async fn a_watcher_flush_defers_to_a_sweep_in_flight() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "queued-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    let _sweep = ScanGuard::acquire(&f.discovery.scanning).expect("pretend a sweep is running");
    f.discovery.pending.lock().unwrap().insert(path.clone());
    assert!(
        !f.discovery.flush_pending().await,
        "the flush claimed to have run while a sweep held the guard"
    );
    assert!(
        f.discovery.pending.lock().unwrap().contains(&path),
        "a queued path was dropped instead of re-queued"
    );
    assert!(f.manager.calls().is_empty());
}

/// A sweep adopts each path once, and a second sweep launched alongside it is a no-op rather
/// than a second pass — the guard above is what makes the second call return immediately.
#[tokio::test]
async fn two_scans_over_the_same_tree_adopt_each_path_once() {
    let root = TempDir::new("cadre-disc");
    for i in 0..40 {
        write_transcript(&root, &format!("race-{i}"), "/x");
    }
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    let a = Arc::clone(&f.discovery);
    let b = Arc::clone(&f.discovery);
    let (_, _) = tokio::join!(
        tokio::spawn(async move { a.scan_once().await }),
        tokio::spawn(async move { b.scan_once().await })
    );
    let mut ids = f.manager.registered_ids();
    ids.sort();
    let unique: HashSet<String> = ids.iter().cloned().collect();
    assert_eq!(ids.len(), unique.len(), "a path was adopted twice");
    assert_eq!(f.discovery.tracked_len(), 40);
}

/// A root that cannot be watched recursively must not stop the others, and must not stop the
/// sweep that covers it.
#[tokio::test]
async fn start_still_resolves_and_scans_when_a_root_cannot_be_watched() {
    let root = TempDir::new("cadre-disc");
    write_transcript(&root, "watch-1", "/x");
    let missing = root.join("missing-root");
    let present = root.path().to_path_buf();
    let f = build(
        move |adapter| {
            vec![
                claude_source(&[&missing], Arc::clone(&adapter)),
                claude_source(&[&present], adapter),
            ]
        },
        None,
        MirrorTuning {
            rescan: Duration::from_millis(20),
            ..MirrorTuning::default()
        },
        None,
    );
    f.discovery.start().await;
    assert_eq!(f.manager.registered_ids(), vec!["watch-1".to_string()]);
    // `start()` refreshes liveness *before* the first scan publishes anything, and again on every
    // tick. At least the one.
    assert!(f.manager.liveness_refreshes.load(Ordering::SeqCst) >= 1);
    f.discovery.stop();
}

/// **new, and the point of it is the platform claim in `watch.rs`.**
///
/// Runs the real `notify` watcher against a real directory on this machine and reports what it
/// actually delivers, so the divergence notes are measured rather than asserted from
/// documentation. The assertion is deliberately weak — event *counts* from
/// `ReadDirectoryChangesW` are not a contract — but "at least one wakeup names the file that
/// changed, with an absolute path" is, and it is the property `scan_paths` depends on.
#[tokio::test(flavor = "multi_thread")]
async fn a_real_recursive_watch_names_the_file_that_changed() {
    let root = TempDir::new("cadre-watch");
    let nested = root.join("encoded-cwd");
    std::fs::create_dir_all(&nested).unwrap();

    let seen = Arc::new(Mutex::new(Vec::<Wakeup>::new()));
    let sink = Arc::clone(&seen);
    let watcher = RootWatcher::start(
        root.path().to_path_buf(),
        Arc::new(move |wakeup| sink.lock().unwrap().push(wakeup)),
    )
    .expect("a recursive watch on a temp directory");

    // Give the backend a moment to arm before the first write; ReadDirectoryChangesW is armed
    // asynchronously and a write that beats it is simply not reported.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let path = nested.join("watched-1.jsonl");
    std::fs::write(&path, "{}\n").unwrap();
    for _ in 0..5 {
        append(&path, "{}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    std::fs::write(nested.join("ignored.txt"), "not a transcript").unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    drop(watcher);

    let seen = seen.lock().unwrap();
    let named: Vec<&PathBuf> = seen
        .iter()
        .filter_map(|wakeup| match wakeup {
            Wakeup::Path(path) => Some(path),
            Wakeup::Sweep => None,
        })
        .collect();
    assert!(
        named.iter().any(|p| p.as_path() == path),
        "the changed transcript was never named: {seen:?}"
    );
    assert!(
        named.iter().all(|p| p.is_absolute()),
        "notify handed back a relative path, which the port does not join a root onto"
    );
    assert!(
        named
            .iter()
            .all(|p| p.extension().is_some_and(|e| e == "jsonl")),
        "the .jsonl filter let something else through: {named:?}"
    );
    eprintln!(
        "[measured] notify wakeups for 1 create + 5 appends + 1 non-transcript write: \
         {} named, {} sweep",
        named.len(),
        seen.len() - named.len()
    );
}

/// **A measurement, not a fence** — `#[ignore]`d because it stalls a thread for 1.5 s on purpose
/// and because event counts from `ReadDirectoryChangesW` are not a contract. Run it with
/// `cargo test -p cadre-daemon-support -- --ignored --nocapture notify_drops`.
///
/// It exists because `watch.rs` claims, from reading `notify-8.2.0/src/windows.rs`, that a
/// `ReadDirectoryChangesW` **buffer overflow is dropped silently on Windows** where Node reports
/// it as `filename === null` — and a claim read out of a dependency's source is a hypothesis
/// until it is run.
///
/// Measured on this machine (Windows 11 Pro 26200, notify 8.2.0), 2026-08-15:
///
/// | run | events delivered | `Flag::Rescan` |
/// | --- | --- | --- |
/// | 6,000 files created, callback returns immediately | **12,000** (create + modify each) | 0 |
/// | 6,000 files created, callback stalled 1.5 s once | **2** | **0** |
///
/// The second row is the divergence, and it is worse than "some events are late": ~11,998
/// notifications were lost with **no** signal that anything was missed. Node, on the same
/// overflow, calls back with a null filename and `mirror-discovery.ts:214` turns that into a full
/// sweep. The port cannot, so the `rescanMs` interval is the only thing that recovers — which is
/// the same safety net the TypeScript has, just carrying more weight here.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "measurement: stalls a thread and writes 6,000 files"]
async fn notify_drops_a_windows_overflow_without_saying_so() {
    let root = TempDir::new("cadre-overflow");
    let seen = Arc::new(Mutex::new(Vec::<Wakeup>::new()));
    let sink = Arc::clone(&seen);
    // Stalling the first callback keeps notify's watch thread from servicing the next completion,
    // which is what lets the kernel's 16 KiB buffer overflow. Without the stall the backend keeps
    // up and every event arrives (the first row of the table above).
    let first = std::sync::atomic::AtomicBool::new(true);
    let watcher = RootWatcher::start(
        root.path().to_path_buf(),
        Arc::new(move |wakeup| {
            if first.swap(false, Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(1500));
            }
            sink.lock().unwrap().push(wakeup);
        }),
    )
    .expect("a recursive watch");
    tokio::time::sleep(Duration::from_millis(300)).await;
    for i in 0..6000 {
        std::fs::write(root.join(format!("burst-{i:06}.jsonl")), "{}").unwrap();
    }
    tokio::time::sleep(Duration::from_millis(4000)).await;
    drop(watcher);

    let seen = seen.lock().unwrap();
    let sweeps = seen.iter().filter(|w| matches!(w, Wakeup::Sweep)).count();
    eprintln!(
        "[measured] 6,000 .jsonl creations against a stalled watcher: {} delivered, {sweeps} rescan",
        seen.len() - sweeps
    );
    assert_eq!(
        sweeps, 0,
        "notify grew a Windows rescan signal; watch.rs's mitigation note can be retired"
    );
    assert!(
        seen.len() < 6000,
        "the overflow did not reproduce, so this run measures nothing"
    );
}

/// **new** — `adopt`'s re-check after `locate()`, tested by racing two adoptions of one path.
///
/// This deliberately bypasses [`ScanGuard`]: the guard serialises *sweeps*, and the race lives
/// inside one. `adopt` awaits `locate()` — a file read — between deciding a path is new and
/// recording that it took it, so a watcher flush and an interval sweep can both get past the
/// `tracked` check for the same file. Without the second check under the lock, the manager gets
/// two `registerDeferredMirror` calls for one transcript and one of the two tailers is orphaned.
#[tokio::test]
async fn adopting_one_path_twice_concurrently_registers_it_once() {
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "raced-1", "/x");
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    let source = &f.discovery.opts.sources[0];
    let size = std::fs::metadata(&path).unwrap().len();
    let now = 1000;
    let info = StatInfo {
        size,
        modified_ms: now,
        created_ms: None,
    };
    tokio::join!(
        f.discovery.adopt(source, &path, &info, now),
        f.discovery.adopt(source, &path, &info, now),
    );
    assert_eq!(f.manager.registered_ids(), vec!["raced-1".to_string()]);
    assert_eq!(f.discovery.tracked_len(), 1);
}

/// **new** — the `relist` branch: a mirror dropped for the listed cap that becomes active again.
///
/// Untested in the TypeScript, and it is the half of design D6 that keeps eviction from being
/// one-way. Without it a transcript that lost its summary once could never get one back, however
/// busy it became — which on a machine at the cap means the session a human is actually working
/// in is the one missing from the roster.
#[tokio::test]
async fn re_lists_a_mirror_that_was_dropped_for_the_cap_and_became_active_again() {
    let root = TempDir::new("cadre-disc");
    let a = write_transcript(&root, "aaa-1", "/x");
    let clock = Arc::new(Mutex::new(1000i64));
    let read = Arc::clone(&clock);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            max_listed_mirrors: Some(1),
            ..MirrorTuning::default()
        },
        Some(Arc::new(move || *read.lock().unwrap())),
    );
    f.discovery.scan_once().await;

    *clock.lock().unwrap() = 2000;
    write_transcript(&root, "bbb-1", "/x");
    f.discovery.scan_once().await; // bbb-1 displaces aaa-1

    *clock.lock().unwrap() = 3000;
    append(&a, r#"{"type":"user","cwd":"/x","sessionId":"aaa-1"}"#);
    f.discovery.scan_once().await; // aaa-1 grew, so it takes the slot back

    // As above: these fixtures have no derivable title, and this test is about listing.
    let lifecycle: Vec<String> = f
        .manager
        .calls()
        .into_iter()
        .filter(|call| !call.starts_with("modified:") && !call.starts_with("untitled:"))
        .collect();
    assert_eq!(
        lifecycle,
        vec![
            "created:aaa-1".to_string(),
            "dropped:aaa-1".to_string(),
            "created:bbb-1".to_string(),
            "dropped:bbb-1".to_string(),
            "created:aaa-1".to_string(),
        ]
    );
    // Both are still tracked: `makeRoom` un-lists, it does not forget, so the next sweep does not
    // re-adopt and thrash the roster.
    assert_eq!(f.discovery.tracked_len(), 2);
}

/// **new, from an independent review of this port.**
///
/// `sourceFor` in the TypeScript is `path.startsWith(root)` — a *string* prefix — so a sibling
/// directory whose name merely begins with a root's is claimed by that root. With
/// `~/.claude/projects` configured, `~/.claude/projects-old/x.jsonl` is handed to the Claude
/// locator and adopted under the Claude adapter. `Path::starts_with` is a component match and
/// does not, which is the one intentional behaviour difference in this module.
#[tokio::test]
async fn a_sibling_directory_whose_name_starts_with_a_root_is_not_that_root() {
    let parent = TempDir::new("cadre-disc");
    let root = parent.join("projects");
    let sibling = parent.join("projects-old");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();
    std::fs::write(
        sibling.join("intruder.jsonl"),
        r#"{"type":"user","cwd":"/x","sessionId":"intruder"}"#.to_string() + "\n",
    )
    .unwrap();

    let f = build(
        move |adapter| vec![claude_source(&[&root], adapter)],
        None,
        MirrorTuning::default(),
        None,
    );
    f.discovery
        .scan_paths([sibling.join("intruder.jsonl")])
        .await;
    assert!(
        f.manager.registered_ids().is_empty(),
        "a file outside every root was adopted under a source's vendor and adapter"
    );
}

/// **new, from an independent review of this port.**
///
/// Every mirror adopted in one sweep shares that sweep's `now`, so ties in `makeRoom` are the
/// common case, not the exotic one. The TypeScript's `tracked` is an insertion-ordered `Map` and
/// its comparison is strictly `<`, so a tie keeps the first-adopted entry as the victim.
///
/// **Repeated, and that is the point.** A `HashMap` without the `seq` tie-break picks whichever
/// tied entry its (randomly seeded) iteration order reaches first, so a single round would pass
/// one run in eight by luck. Eight tied entries over ten rounds makes a tie-blind comparison
/// survive with probability 8^-10 — small enough to call this a fence rather than a coin flip,
/// and the failure message says which round caught it.
#[tokio::test]
async fn a_tie_in_the_listed_cap_evicts_the_first_adopted_mirror() {
    const TIED: usize = 8;
    for round in 0..10 {
        let root = TempDir::new("cadre-disc");
        for i in 0..TIED {
            write_transcript(&root, &format!("t-{i}"), "/x");
        }
        let clock = Arc::new(Mutex::new(1000i64));
        let read = Arc::clone(&clock);
        let f = build(
            |adapter| vec![claude_source(&[root.path()], adapter)],
            None,
            MirrorTuning {
                max_listed_mirrors: Some(TIED),
                ..MirrorTuning::default()
            },
            Some(Arc::new(move || *read.lock().unwrap())),
        );
        f.discovery.scan_once().await;
        let adopted = f.manager.registered_ids();
        assert_eq!(adopted.len(), TIED);

        // One more, a tick later, so something tied has to be displaced.
        *clock.lock().unwrap() = 2000;
        write_transcript(&root, "t-late", "/x");
        f.discovery.scan_once().await;

        let dropped: Vec<String> = f
            .manager
            .calls()
            .into_iter()
            .filter(|call| call.starts_with("dropped:"))
            .collect();
        assert_eq!(
            dropped,
            vec![format!("dropped:{}", adopted[0])],
            "round {round}: a tie evicted something other than the first-adopted mirror"
        );
    }
}

/// **new, from an independent review of this port.**
///
/// `checkIdle` walks an insertion-ordered `Map` in the TypeScript, so its `ended` events arrive in
/// adoption order. Collecting under the lock and emitting after it is forced here (calling the
/// manager while holding the lock invites a deadlock through any handler that reads back), but the
/// *order* is not forced and must not become a `HashMap`'s.
#[tokio::test]
async fn idle_mirrors_end_in_adoption_order() {
    let root = TempDir::new("cadre-disc");
    let ids = ["i-1", "i-2", "i-3", "i-4", "i-5", "i-6", "i-7", "i-8"];
    for id in ids {
        write_transcript(&root, id, "/x");
    }
    let clock = Arc::new(Mutex::new(1000i64));
    let read = Arc::clone(&clock);
    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning {
            idle: Duration::from_millis(500),
            ..MirrorTuning::default()
        },
        Some(Arc::new(move || *read.lock().unwrap())),
    );
    f.discovery.scan_once().await;
    let adopted = f.manager.registered_ids();
    assert_eq!(adopted.len(), ids.len());

    *clock.lock().unwrap() = 2000;
    f.discovery.check_idle();

    let ended: Vec<String> = f
        .manager
        .calls()
        .into_iter()
        .filter_map(|call| call.strip_prefix("ended:").map(str::to_string))
        .collect();
    assert_eq!(ended, adopted, "ended events did not follow adoption order");
}

/// `adopt` recorded nothing when `locate` refused, so a refused file was re-opened and re-parsed
/// on every sweep. Harmless while almost nothing was refused; not harmless once the
/// agent-session rules refuse more files than they accept.
#[tokio::test]
async fn a_refused_path_is_not_relocated_until_its_mtime_moves() {
    let root = TempDir::new("cadre-disc");
    let path = root.write(
        Path::new("refused.jsonl"),
        "{\"isSidechain\":true,\"cwd\":\"/home/me/proj\"}\n",
    );
    let locate = Arc::new(RefusingLocator::default());
    let counted = Arc::clone(&locate);
    let root_path = root.path().to_path_buf();
    let f = build(
        move |adapter| {
            vec![MirrorSource {
                vendor: Vendor::Claude,
                roots: vec![root_path],
                index_watches: Vec::new(),
                locate: counted as Arc<dyn MirrorLocator>,
                adapter,
            }]
        },
        None,
        MirrorTuning::default(),
        None,
    );

    f.discovery.scan_once().await;
    f.discovery.scan_once().await;
    assert_eq!(
        locate.calls.load(Ordering::SeqCst),
        1,
        "re-located an unchanged refusal"
    );

    set_mtime(&path, 2_000_000_000_000);
    f.discovery.scan_once().await;
    assert_eq!(
        locate.calls.load(Ordering::SeqCst),
        2,
        "a changed file must be reconsidered"
    );
}

/// The memo is bounded by what a sweep sees, unlike `claimed_paths`.
#[tokio::test]
async fn a_full_sweep_forgets_a_refusal_for_a_path_it_no_longer_sees() {
    let root = TempDir::new("cadre-disc");
    let body = "{\"isSidechain\":true,\"cwd\":\"/home/me/proj\"}\n".to_string();
    let path = root.write(Path::new("refused.jsonl"), body.clone());
    let locate = Arc::new(RefusingLocator::default());
    let counted = Arc::clone(&locate);
    let root_path = root.path().to_path_buf();
    let f = build(
        move |adapter| {
            vec![MirrorSource {
                vendor: Vendor::Claude,
                roots: vec![root_path],
                index_watches: Vec::new(),
                locate: counted as Arc<dyn MirrorLocator>,
                adapter,
            }]
        },
        None,
        MirrorTuning::default(),
        None,
    );

    f.discovery.scan_once().await;
    assert_eq!(locate.calls.load(Ordering::SeqCst), 1);
    std::fs::remove_file(&path).unwrap();
    f.discovery.scan_once().await; // the sweep no longer sees it: the entry is pruned
    root.write(Path::new("refused.jsonl"), body);
    f.discovery.scan_once().await;
    assert_eq!(
        locate.calls.load(Ordering::SeqCst),
        2,
        "a re-created path must be reconsidered"
    );
}

/// A half-written first line parses to nothing, so `locate` refuses it. If the rest of that line
/// lands inside the same millisecond the mtime does not move — keyed on mtime alone the file would
/// stay invisible while it sat still. Size is the second half of the key.
#[tokio::test]
async fn a_refused_path_that_grew_without_its_mtime_moving_is_reconsidered() {
    let root = TempDir::new("cadre-disc");
    let path = root.write(Path::new("growing.jsonl"), "{\"cwd\":\"/home/me/pr");
    let pinned = 1_700_000_000_000;
    set_mtime(&path, pinned);
    let locate = Arc::new(RefusingLocator::default());
    let counted = Arc::clone(&locate);
    let root_path = root.path().to_path_buf();
    let f = build(
        move |adapter| {
            vec![MirrorSource {
                vendor: Vendor::Claude,
                roots: vec![root_path],
                index_watches: Vec::new(),
                locate: counted as Arc<dyn MirrorLocator>,
                adapter,
            }]
        },
        None,
        MirrorTuning::default(),
        // Inside the freshness window of the pinned mtime, so the refusal is memoised rather than
        // skipped as stale.
        Some(fixed_clock(pinned + 1000)),
    );

    f.discovery.scan_once().await;
    assert_eq!(locate.calls.load(Ordering::SeqCst), 1);

    std::fs::write(&path, "{\"cwd\":\"/home/me/proj\",\"type\":\"user\"}\n").unwrap();
    set_mtime(&path, pinned); // the completing write, with the mtime pinned back
    f.discovery.scan_once().await;
    assert_eq!(
        locate.calls.load(Ordering::SeqCst),
        2,
        "a file that grew was not reconsidered -- the memo key is missing size"
    );
}

/// **new, for `session.search`.**
///
/// The search enumerates history from this index rather than walking the vendor roots again, so the
/// projection has to say two things correctly. **Vendor comes from the owning root**, because it
/// picks the normalizer, and a Codex rollout handed to the Claude normalizer is not an error but a
/// silently empty search. And **an un-listed entry is still reported**: `makeRoom` un-lists to keep
/// the roster short, and being too old to show in a sidebar is not a reason to be unfindable.
#[tokio::test]
async fn the_tracked_index_reports_each_transcripts_own_vendor_and_the_un_listed_ones_too() {
    let claude_root = TempDir::new("cadre-disc-claude");
    let codex_root = TempDir::new("cadre-disc-codex");
    write_transcript(&claude_root, "aaa-1", "/x");
    write_rollout(&codex_root, "bbb-1", "/y");

    let clock = Arc::new(Mutex::new(1000i64));
    let read = Arc::clone(&clock);
    let f = build(
        |adapter| {
            vec![
                claude_source(&[claude_root.path()], Arc::clone(&adapter)),
                codex_source(&[codex_root.path()], adapter),
            ]
        },
        None,
        // One listed slot for two transcripts, so exactly one of them is un-listed — which is the
        // case that must still be searchable.
        MirrorTuning {
            max_listed_mirrors: Some(1),
            ..MirrorTuning::default()
        },
        Some(Arc::new(move || *read.lock().unwrap())),
    );
    f.discovery.scan_once().await;

    let tracked = f.discovery.tracked_transcripts();
    assert_eq!(
        tracked.len(),
        2,
        "both transcripts are searchable: {tracked:?}"
    );
    let vendor_of = |session_id: &str| {
        tracked
            .iter()
            .find(|t| t.session_id == session_id)
            .map(|t| t.vendor)
    };
    assert_eq!(vendor_of("aaa-1"), Some(Vendor::Claude));
    assert_eq!(vendor_of("bbb-1"), Some(Vendor::Codex));
    assert!(
        tracked.iter().any(|t| !t.listed),
        "one of the two lost its roster slot, and the index says which: {tracked:?}"
    );
    assert!(
        tracked.iter().all(|t| t.path.is_file()),
        "a target the engine cannot open is not a target: {tracked:?}"
    );
    assert!(
        tracked.iter().all(|t| t.modified_ms > 0),
        "the mtime orders and date-filters the scan, so it must be real: {tracked:?}"
    );
}

// ── The sharded stat ──────────────────────────────────────────────────────────────────────────

/// **new.** `stat_all` splits a large batch across blocking shards, and the sweep depends on it
/// returning the same thing the sequential loop returned — same paths, same order, missing files
/// dropped rather than represented by a hole.
///
/// The count is deliberately above [`STAT_SHARD_FLOOR`]: below it the helper takes the sequential
/// branch, so a smaller corpus would assert nothing about the sharding this test exists for.
#[tokio::test]
async fn a_sharded_stat_preserves_order_and_drops_what_it_cannot_stat() {
    let dir = TempDir::new("mirror-stat-all");
    let count = STAT_SHARD_FLOOR * 3 + 7; // enough to span every shard, and not a multiple of it
    let mut paths = Vec::new();
    for index in 0..count {
        // Distinct lengths so a mismatched `size` cannot pass by coincidence.
        paths.push(dir.write(format!("t-{index:04}.jsonl"), "x".repeat(index + 1)));
    }
    // Two absentees, one mid-batch and one last, so a shard that drops a path cannot shift the rest.
    let missing_middle = dir.join("gone-middle.jsonl");
    let missing_last = dir.join("gone-last.jsonl");
    paths.insert(count / 2, missing_middle.clone());
    paths.push(missing_last.clone());

    let stated = stat_all(paths.clone()).await;

    let want: Vec<&PathBuf> = paths
        .iter()
        .filter(|path| **path != missing_middle && **path != missing_last)
        .collect();
    let got: Vec<&PathBuf> = stated.iter().map(|(path, _)| path).collect();
    assert_eq!(got, want, "sharding must not reorder or lose a path");

    for (path, info) in &stated {
        let expected = std::fs::metadata(path).expect("temp file").len();
        assert_eq!(info.size, expected, "wrong size for {}", path.display());
        assert!(
            info.modified_ms > 0,
            "mtime orders the sweep, so it must be real"
        );
    }
}

/// **new.** The floor branch is the one every other test in this file exercises, so it is worth
/// pinning that it agrees with the sharded branch rather than being a separate code path nobody
/// compares.
#[tokio::test]
async fn a_batch_below_the_shard_floor_stats_to_the_same_answer() {
    let dir = TempDir::new("mirror-stat-small");
    let paths: Vec<PathBuf> = (0..8)
        .map(|index| dir.write(format!("s-{index}.jsonl"), "y".repeat(index + 1)))
        .collect();

    let stated = stat_all(paths.clone()).await;

    assert_eq!(
        stated
            .iter()
            .map(|(path, _)| path.clone())
            .collect::<Vec<_>>(),
        paths,
        "the sequential branch reports the same paths in the same order"
    );
    assert_eq!(stated.len(), 8);
}

// ── the publishing boundary ───────────────────────────────────────────────────────────────────

/// **A conversation outside every registered folder is not published.** The reported defect.
///
/// Discovery scans the whole vendor root by design, and every mirror used to be stamped with the
/// machine's one binding — so `list_session_summaries_for` handed a sharee every conversation on the
/// box, including folders nobody had shared. Measured where this was reported: 197 of 483 published
/// sessions sat outside every registered folder, across 57 directories.
///
/// `binding_id: None` is the assertion, because that is exactly what keeps a mirror off the relay
/// (`MirrorDiscoveryOptions::binding_id`: "None keeps them local-only").
#[tokio::test]
async fn does_not_bind_a_conversation_outside_every_registered_folder() {
    let root = TempDir::new("cadre-scope-out");
    write_transcript(&root, "blender-1", "/home/me/blender");
    let f = build_scoped(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Some("b1"),
        MirrorTuning::default(),
        None,
        Some(Arc::new(|cwd: &str| cwd == "/home/me/cadre")),
    );
    f.discovery.scan_once().await;

    let registered = f.manager.registered.lock().unwrap();
    assert_eq!(registered.len(), 1, "still discovered, and still tailed");
    assert_eq!(
        registered[0].binding_id, None,
        "an unregistered folder's conversation carries no binding, so it never crosses the relay"
    );
}

/// And the other half: a registered folder's conversation **is** published, so the boundary is a
/// filter rather than an off switch. Without this the test above passes against a build that simply
/// stopped binding anything.
#[tokio::test]
async fn still_binds_a_conversation_inside_a_registered_folder() {
    let root = TempDir::new("cadre-scope-in");
    write_transcript(&root, "cadre-1", "/home/me/cadre");
    let f = build_scoped(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Some("b1"),
        MirrorTuning::default(),
        None,
        Some(Arc::new(|cwd: &str| cwd == "/home/me/cadre")),
    );
    f.discovery.scan_once().await;

    assert_eq!(
        f.manager.registered.lock().unwrap()[0]
            .binding_id
            .as_deref(),
        Some("b1")
    );
}

/// No scope supplied means every directory publishes — the previous behaviour, kept for an embedder
/// with no project registry to ask. Asserted so the permissive default is a decision on the record
/// rather than something a later reader has to infer from an `is_none_or`.
#[tokio::test]
async fn publishes_everything_when_no_scope_is_supplied() {
    let root = TempDir::new("cadre-scope-none");
    write_transcript(&root, "anywhere-1", "/home/me/somewhere-else");
    let f = build_scoped(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Some("b1"),
        MirrorTuning::default(),
        None,
        None,
    );
    f.discovery.scan_once().await;

    assert_eq!(
        f.manager.registered.lock().unwrap()[0]
            .binding_id
            .as_deref(),
        Some("b1")
    );
}

/// **A conversation outside every registered folder is titled *and* remembered.**
///
/// Issue #485 reversed. It used to be titled on the local list but not written to `mirror_title`,
/// because a derived title is often the first thing the human typed and a stored row for an unshared
/// folder is a durable copy of a private prompt. The trade did not hold: only 294 of ~575
/// conversations on the machine this was reported from were inside a registered folder, so the rest
/// re-derived on every boot and wore their folder name until they did — on the screen of the person
/// who wrote those prompts.
///
/// The publication gate is a different one and still binds; `does_not_bind_a_conversation_outside_/// every_registered_folder` is where that is asserted, and it is what actually keeps a title off a
/// relay. Both halves are needed: a build that stopped remembering would fail here, and a build that
/// started publishing would fail there.
#[tokio::test]
async fn titles_and_remembers_a_conversation_outside_every_registered_folder() {
    let root = TempDir::new("cadre-scope-title");
    write_titled_transcript(
        &root,
        "cadre-1",
        "/home/me/cadre",
        "Repair the relay handshake",
    );
    write_titled_transcript(
        &root,
        "blender-1",
        "/home/me/blender",
        "Rig the character arm",
    );
    let f = build_scoped(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Some("b1"),
        MirrorTuning::default(),
        None,
        Some(Arc::new(|cwd: &str| cwd == "/home/me/cadre")),
    );
    f.discovery.scan_once().await;

    let calls = f.manager.calls();
    let titled: Vec<&String> = calls.iter().filter(|c| c.starts_with("title:")).collect();
    assert_eq!(
        titled.len(),
        2,
        "both are named for the person at the keyboard: {calls:?}"
    );
    assert!(
        calls.contains(&"title:blender-1:Rig the character arm".to_string()),
        "{calls:?}"
    );

    let remembered: Vec<&String> = calls
        .iter()
        .filter(|c| c.starts_with("remembered:"))
        .collect();
    assert_eq!(
        remembered.len(),
        2,
        "and both are kept for the next boot: {calls:?}"
    );
    assert!(
        remembered
            .iter()
            .any(|c| c.starts_with("remembered:blender-1:Rig the character arm:")),
        "the unregistered folder's title is stored too: {calls:?}"
    );
    // The cwd still travels with the row. It is provenance now rather than a scope test, but a row
    // that lost it would be a row that cannot say which folder it belongs to.
    assert!(
        remembered.iter().any(|c| c.ends_with(":/home/me/blender")),
        "{calls:?}"
    );
}

/// With no scope supplied, everything is remembered — as it is with one. Kept as the embedder's case.
#[tokio::test]
async fn remembers_every_title_when_no_scope_is_supplied() {
    let root = TempDir::new("cadre-scope-title-none");
    write_titled_transcript(
        &root,
        "anywhere-1",
        "/home/me/elsewhere",
        "Something else entirely",
    );
    let f = build_scoped(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Some("b1"),
        MirrorTuning::default(),
        None,
        None,
    );
    f.discovery.scan_once().await;

    let calls = f.manager.calls();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.starts_with("remembered:"))
            .count(),
        1,
        "{calls:?}"
    );
}

/// **The binding does not change what is remembered**, which is what makes the rule one rule.
///
/// Two daemons over the same refusing scope, one publishing and one not. #485 made these disagree —
/// the write was gated on the scope, then un-gated for a daemon with no binding to publish over, so
/// "is this remembered" had two answers depending on a fact about the relay that has nothing to do
/// with the local roster. Both now say yes, and this is the test that would catch a build
/// reintroducing either half of that gate.
#[tokio::test]
async fn remembers_a_title_the_scope_refuses_whether_or_not_the_daemon_publishes() {
    for (label, binding) in [("local-only", None), ("bound", Some("b1"))] {
        let root = TempDir::new("cadre-scope-title-binding");
        write_titled_transcript(
            &root,
            "blender-1",
            "/home/me/blender",
            "Rig the character arm",
        );
        let f = build_scoped(
            |adapter| vec![claude_source(&[root.path()], adapter)],
            binding,
            MirrorTuning::default(),
            None,
            // A scope that refuses this directory, exactly as an empty project list does.
            Some(Arc::new(|cwd: &str| cwd == "/home/me/cadre")),
        );
        f.discovery.scan_once().await;

        let calls = f.manager.calls();
        assert_eq!(
            calls
                .iter()
                .filter(|c| c.starts_with("remembered:"))
                .count(),
            1,
            "the {label} daemon did not remember a refused folder's title: {calls:?}"
        );
    }
}

/// A title is read once and memoised, however the scope answers.
///
/// `titled_size` answers "has this file changed since I read it", and nothing else may be folded into
/// it: an entry that came back un-memoised would be re-read by every 15-second sweep, for ever, which
/// is an I/O leak proportional to the corpus. #485 made this a live trap by adding a second question
/// beside the memo; the trap is gone with the gate, and the memo it protected is asserted here still.
/// Run the pass **twice** and count reads: the second must open nothing.
#[tokio::test]
async fn a_derived_title_is_memoised_and_not_read_again() {
    let root = TempDir::new("cadre-scope-title-memo");
    write_titled_transcript(
        &root,
        "blender-1",
        "/home/me/blender",
        "Rig the character arm",
    );
    let locate = claude_locator();
    let f = build_scoped(
        |adapter| {
            vec![claude_source_with(
                &[root.path()],
                adapter,
                Arc::clone(&locate),
            )]
        },
        Some("b1"),
        MirrorTuning::default(),
        None,
        Some(Arc::new(|cwd: &str| cwd == "/home/me/cadre")),
    );
    f.discovery.scan_once().await;
    let after_first = locate.title_calls.load(Ordering::SeqCst);
    assert_eq!(after_first, 1, "the transcript was read once");

    f.discovery.derive_titles().await;
    assert_eq!(
        locate.title_calls.load(Ordering::SeqCst),
        after_first,
        "and never again -- growth is the only trigger"
    );
}

/// **new.** A shard that panics costs its own slice and nothing else.
///
/// The branch exists because a `spawn_blocking` join can fail, and it must not take the sweep with
/// it: the surviving shards' paths still have to arrive, in order, and the panic must not propagate
/// into the sweep's own task. What is *lost* is one pass over that slice, which the next sweep redoes.
///
/// It cannot cause a wrong retirement, and that is the property worth stating plainly here because it
/// is the one a reader will worry about: [`MirrorDiscovery::sweep`] fills `seen` from the walk, before
/// it stats anything, and `seen` is retirement's only input — so a path whose shard died is still
/// known to exist. `a_full_sweep_retires_a_mirror_whose_file_is_gone` covers the other direction.
#[tokio::test]
async fn a_panicking_stat_shard_loses_its_own_slice_and_no_other() {
    let dir = TempDir::new("mirror-shard-panic");
    let kept: Vec<PathBuf> = (0..3)
        .map(|index| dir.write(format!("k-{index}.jsonl"), "x"))
        .collect();

    let later: Vec<PathBuf> = (0..2)
        .map(|index| dir.write(format!("z-{index}.jsonl"), "y"))
        .collect();

    /// One shard's worth of work, and a delay so the *second* surviving shard finishes first.
    fn shard(
        paths: Vec<PathBuf>,
        delay_ms: u64,
    ) -> tokio::task::JoinHandle<Vec<(PathBuf, StatInfo)>> {
        tokio::task::spawn_blocking(move || {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            paths
                .into_iter()
                .filter_map(|path| {
                    let info = std::fs::metadata(&path).ok().as_ref().and_then(stat_info)?;
                    Some((path, info))
                })
                .collect::<Vec<_>>()
        })
    }

    let doomed = tokio::task::spawn_blocking(|| -> Vec<(PathBuf, StatInfo)> {
        panic!("a shard died");
    });
    // The slow one is handed over *first*, so completion order is the reverse of handle order and the
    // assertion below is about the join order rather than about which thread happened to win.
    let slow = shard(kept.clone(), 60);
    let quick = shard(later.clone(), 0);

    // Doomed first, so an implementation that stopped at the first error would drop both surviving
    // shards behind it — this catches that as well as the panic itself.
    let got = collect_shards(vec![doomed, slow, quick], 3).await;

    let want: Vec<PathBuf> = kept.iter().chain(later.iter()).cloned().collect();
    assert_eq!(
        got.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>(),
        want,
        "surviving shards must arrive in handle order, whichever finished first"
    );
}

// ── the locate cache ──────────────────────────────────────────────────────────────────────────

/// **A second daemon over a warm index adopts without opening a single transcript.**
///
/// This is the whole of [`crate::mirror_entry`], measured the only way it can be: by counting reads.
/// `tracked` and `rejected` are in-memory, so before the table every restart re-`locate`d every
/// `.jsonl` under both vendor roots — ~2,507 of them on the machine this was written for, ~180 ms
/// warm and ~28 s cold — to learn what the previous boot already knew.
///
/// Two discoveries over one `RecordingManager`, which is what carries the cache between them exactly
/// as `cadre.db` does in the real thing. The first pair of assertions gives the last one its meaning:
/// without them a build whose cache never populated would still show zero reads on a fixture that
/// adopted nothing.
#[tokio::test]
async fn a_warm_index_adopts_without_reading_a_transcript() {
    let root = TempDir::new("cadre-entry-warm");
    write_transcript(&root, "one", "/home/me/cadre");
    write_transcript(&root, "two", "/home/me/cadre");
    let manager = Arc::new(RecordingManager::default());

    let cold_locate = claude_locator();
    let cold = build_with_manager(
        |adapter| {
            vec![claude_source_with(
                &[root.path()],
                adapter,
                Arc::clone(&cold_locate),
            )]
        },
        Arc::clone(&manager),
    );
    cold.scan_once().await;
    assert_eq!(
        manager.registered_ids().len(),
        2,
        "the cold boot adopted both"
    );
    assert_eq!(
        cold_locate.locate_calls.load(Ordering::SeqCst),
        2,
        "and paid a read for each"
    );

    // A second daemon: new discovery, new in-memory `tracked`, the same remembered answers.
    let warm_locate = claude_locator();
    let warm = build_with_manager(
        |adapter| {
            vec![claude_source_with(
                &[root.path()],
                adapter,
                Arc::clone(&warm_locate),
            )]
        },
        Arc::clone(&manager),
    );
    warm.scan_once().await;

    assert_eq!(
        warm_locate.locate_calls.load(Ordering::SeqCst),
        0,
        "the warm boot re-opened a transcript it had already read"
    );
}

/// A transcript that **grew** is read again; its neighbour that did not is still free.
///
/// The pair matters. A cache that never invalidated would pass the test above and be wrong; one that
/// invalidated everything on any change would pass it and be useless.
#[tokio::test]
async fn a_changed_transcript_is_re_read_and_its_neighbour_is_not() {
    let root = TempDir::new("cadre-entry-changed");
    write_transcript(&root, "still", "/home/me/cadre");
    let grew = write_transcript(&root, "grew", "/home/me/cadre");
    let manager = Arc::new(RecordingManager::default());

    let cold = build_with_manager(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Arc::clone(&manager),
    );
    cold.scan_once().await;

    // Append, which moves both halves of the freshness key.
    append(&grew, "{\"note\":\"more\"}");

    let warm_locate = claude_locator();
    let warm = build_with_manager(
        |adapter| {
            vec![claude_source_with(
                &[root.path()],
                adapter,
                Arc::clone(&warm_locate),
            )]
        },
        Arc::clone(&manager),
    );
    warm.scan_once().await;

    assert_eq!(
        warm_locate.locate_calls.load(Ordering::SeqCst),
        1,
        "exactly the changed transcript was re-read"
    );
}

/// **A remembered refusal is not re-read either**, which is most of what the table buys.
///
/// Roughly 1,500 of the 2,507 files on the corpus measured are subagent transcripts and
/// non-interactive rollouts. `locate` refuses each, and before this every one was re-opened and
/// re-parsed on every boot to be refused again. A cache that stored only successes would leave the
/// majority of the work exactly where it was.
#[tokio::test]
async fn a_remembered_refusal_is_not_read_again() {
    let root = TempDir::new("cadre-entry-refusal");
    // No `cwd`, so the locator refuses it — the reduced stand-in for a subagent transcript.
    let path = root.path().join("refused.jsonl");
    std::fs::write(&path, "{\"note\":\"no cwd here\"}\n").unwrap();
    let manager = Arc::new(RecordingManager::default());

    let cold_locate = claude_locator();
    let cold = build_with_manager(
        |adapter| {
            vec![claude_source_with(
                &[root.path()],
                adapter,
                Arc::clone(&cold_locate),
            )]
        },
        Arc::clone(&manager),
    );
    cold.scan_once().await;
    assert_eq!(
        cold_locate.locate_calls.load(Ordering::SeqCst),
        1,
        "refused, having read it"
    );
    assert!(manager.registered_ids().is_empty(), "and adopted nothing");

    let warm_locate = claude_locator();
    let warm = build_with_manager(
        |adapter| {
            vec![claude_source_with(
                &[root.path()],
                adapter,
                Arc::clone(&warm_locate),
            )]
        },
        Arc::clone(&manager),
    );
    warm.scan_once().await;

    assert_eq!(
        warm_locate.locate_calls.load(Ordering::SeqCst),
        0,
        "the refusal was re-derived instead of remembered"
    );
    assert!(
        manager.registered_ids().is_empty(),
        "and it is still refused"
    );
}

/// **The boot slice is spent only on transcripts it has to read**, so a warm roster arrives whole.
///
/// `initial_adopt` rations adoption because adoption costs a `locate`; that sentence is what the
/// budget rests on. Once the answer is remembered adoption costs a map lookup, and charging the
/// slice for one would leave conversations off the first roster to protect against work nobody is
/// doing — which is the reported symptom, a machine with hundreds of conversations showing 64.
///
/// `initial_adopt: 1` against three transcripts: cold lists one and defers two, warm defers none.
#[tokio::test]
async fn the_boot_slice_is_spent_only_on_transcripts_it_has_to_read() {
    let root = TempDir::new("cadre-entry-budget");
    write_transcript(&root, "a", "/home/me/cadre");
    write_transcript(&root, "b", "/home/me/cadre");
    write_transcript(&root, "c", "/home/me/cadre");
    let manager = Arc::new(RecordingManager::default());
    let tuning = MirrorTuning {
        initial_adopt: 1,
        ..MirrorTuning::default()
    };

    let cold = build_with_manager_tuned(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Arc::clone(&manager),
        tuning,
    );
    assert_eq!(
        cold.adopt_recent(1).await,
        Some(2),
        "the cold slice deferred the other two"
    );
    assert_eq!(manager.registered_ids().len(), 1, "and adopted its one");
    // The hydrate task behind the boot, which is what fills the cache for the next start.
    cold.scan_once().await;
    assert_eq!(manager.registered_ids().len(), 3);

    let warm = build_with_manager_tuned(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Arc::clone(&manager),
        tuning,
    );
    assert_eq!(
        warm.adopt_recent(1).await,
        Some(0),
        "nothing was deferred: every answer was already known, so nothing cost a read"
    );
}

/// A row whose transcript has been deleted is forgotten by the sweep that notices.
///
/// Nothing else ever revisits it — the cache is keyed by path, and a path that no longer exists is
/// never a candidate again — so without this the table grows for the life of the machine and is
/// bounded only by its cap, which is a bound on the damage rather than a cleanup.
#[tokio::test]
async fn a_deleted_transcript_loses_its_remembered_answer() {
    let root = TempDir::new("cadre-entry-deleted");
    let doomed = write_transcript(&root, "doomed", "/home/me/cadre");
    write_transcript(&root, "kept", "/home/me/cadre");
    let manager = Arc::new(RecordingManager::default());

    let discovery = build_with_manager(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        Arc::clone(&manager),
    );
    discovery.scan_once().await;
    assert_eq!(manager.cached_paths().len(), 2);

    std::fs::remove_file(&doomed).unwrap();
    discovery.scan_once().await;

    let remaining = manager.cached_paths();
    assert_eq!(
        remaining.len(),
        1,
        "the deleted transcript's row went with it: {remaining:?}"
    );
    assert!(remaining[0].ends_with("kept.jsonl"), "{remaining:?}");
}

/// **new.** A cold boot must not publish a page of green dots.
///
/// `ends_a_mirror_whose_transcript_was_last_written_before_the_idle_window` already pins the
/// *sweep*: a transcript nobody has touched for 20 h is flipped to ended once `check_idle` runs.
/// This pins the moment before it, which had no answer of its own — registration hardcoded
/// `running` and left the correction to a sweep up to `rescan` away.
///
/// That gap is invisible on a warm daemon and is the whole bug on a cold one. A boot adopts the
/// whole corpus at once, so every conversation the machine has ever had goes out as running and is
/// then walked back one sweep later; the roster a person sees in the first seconds after starting
/// the engine says every long-finished conversation is live.
///
/// Deliberately **no `check_idle()` call**: the assertion is that the row was right when it was
/// registered, not that something later repaired it.
#[tokio::test]
async fn registers_a_long_finished_transcript_as_ended_without_waiting_for_a_sweep() {
    let base = (now_ms() / 1000) * 1000;
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "cold-1", "/x");
    set_mtime(&path, base - 20 * 60 * 60 * 1000);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;

    let registered = f.manager.registered.lock().unwrap();
    let mirror = registered
        .iter()
        .find(|m| m.session_id == "cold-1")
        .expect("the transcript was adopted");
    assert_eq!(
        mirror.status,
        MirrorStatus::Ended,
        "a transcript untouched for 20 h was registered as running, so the roster shows it live \
         until the first idle sweep"
    );
}

/// **new.** Ended-at-birth must not be a one-way door.
///
/// Raised by the independent review of the change above: registering a stale transcript as ended
/// puts it in a state `check_idle` deliberately skips (it only considers entries that are
/// *running*), so if nothing else could move it back, a conversation the user resumed would stay
/// grey for ever. Growth is what moves it, and this is the test that says so — without it the only
/// coverage of the path is incidental, in a test about dating rows.
#[tokio::test]
async fn returns_a_stale_mirror_to_running_when_its_transcript_grows_again() {
    let base = (now_ms() / 1000) * 1000;
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "woken-1", "/x");
    set_mtime(&path, base - 20 * 60 * 60 * 1000);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;
    assert_eq!(
        f.manager
            .registered
            .lock()
            .unwrap()
            .iter()
            .find(|m| m.session_id == "woken-1")
            .expect("adopted")
            .status,
        MirrorStatus::Ended,
        "precondition: the row starts ended, or this test proves nothing"
    );

    // Somebody picks the conversation back up.
    append(&path, r#"{"type":"user","cwd":"/x","sessionId":"woken-1"}"#);
    set_mtime(&path, base);
    f.discovery.scan_once().await;

    assert!(
        f.manager.calls().contains(&"running:woken-1".to_string()),
        "a conversation that was resumed stayed grey: {:?}",
        f.manager.calls()
    );
}

/// The other half of the same rule, and what keeps the fix from being "always ended": a transcript
/// written *within* the idle window is somebody's live conversation, and a cold boot must still
/// say so.
#[tokio::test]
async fn registers_a_freshly_written_transcript_as_running() {
    let base = (now_ms() / 1000) * 1000;
    let root = TempDir::new("cadre-disc");
    let path = write_transcript(&root, "warm-1", "/x");
    set_mtime(&path, base - 1000);

    let f = build(
        |adapter| vec![claude_source(&[root.path()], adapter)],
        None,
        MirrorTuning::default(),
        Some(fixed_clock(base)),
    );
    f.discovery.scan_once().await;

    let registered = f.manager.registered.lock().unwrap();
    let mirror = registered
        .iter()
        .find(|m| m.session_id == "warm-1")
        .expect("the transcript was adopted");
    assert_eq!(
        mirror.status,
        MirrorStatus::Running,
        "a transcript written a second ago was registered as ended"
    );
}

/// #998 §4: an app-title index watched with `notify` updates the mirror title without waiting for
/// the periodic `rescan` timer.
#[tokio::test]
async fn index_watcher_refreshes_titles_without_polling() {
    let base = (now_ms() / 1000) * 1000;
    let root = TempDir::new("cadre-disc");
    let index_dir = TempDir::new("cadre-idx");
    let index_file = index_dir.path().join("session_index.jsonl");
    let path = write_rollout(&root, "watched-idx-1", "/x");
    set_mtime(&path, base - 1000);

    struct FileIndexLocator {
        index_file: PathBuf,
    }

    #[async_trait::async_trait]
    impl MirrorLocator for FileIndexLocator {
        async fn locate(&self, path: &Path) -> Option<MirrorLocation> {
            TestLocator {
                vendor: Vendor::Codex,
                title_calls: AtomicUsize::new(0),
                locate_calls: AtomicUsize::new(0),
            }
            .locate(path)
            .await
        }

        async fn title(&self, _path: &Path) -> Option<String> {
            Some("Derived fallback".to_string())
        }

        async fn indexed_titles(&self) -> Option<Arc<HashMap<String, String>>> {
            let text = tokio::fs::read_to_string(&self.index_file).await.ok()?;
            let map = crate::app_titles::parse_codex_session_index(&text)
                .into_iter()
                .map(|(id, rec)| (id, rec.title))
                .collect();
            Some(Arc::new(map))
        }
    }

    let root_path = root.path().to_path_buf();
    let idx_dir_path = index_dir.path().to_path_buf();
    let idx_file_for_locator = index_file.clone();
    let tuning = MirrorTuning {
        rescan: Duration::from_secs(3600),
        ..MirrorTuning::default()
    };
    let f = build(
        move |adapter| {
            vec![MirrorSource {
                vendor: Vendor::Codex,
                roots: vec![root_path],
                index_watches: vec![IndexWatch {
                    root: idx_dir_path,
                    recursive: false,
                    matches: Arc::new(crate::app_titles::is_codex_title_index_file),
                }],
                locate: Arc::new(FileIndexLocator {
                    index_file: idx_file_for_locator,
                }),
                adapter,
            }]
        },
        None,
        tuning,
        None,
    );

    f.discovery.start().await;
    let mut initial_seen = false;
    for _ in 0..40 {
        if f.manager
            .calls()
            .contains(&"title:watched-idx-1:Derived fallback".to_string())
        {
            initial_seen = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        initial_seen,
        "initial derived title did not arrive: {:?}",
        f.manager.calls()
    );

    std::fs::write(
        &index_file,
        "{\"id\":\"watched-idx-1\",\"thread_name\":\"Live Desktop Rename\"}\n",
    )
    .unwrap();

    let mut updated = false;
    for _ in 0..60 {
        if f.manager
            .calls()
            .contains(&"title:watched-idx-1:Live Desktop Rename".to_string())
        {
            updated = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    f.discovery.stop();
    assert!(
        updated,
        "notify index watcher did not refresh the title: {:?}",
        f.manager.calls()
    );
}
