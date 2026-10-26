//! Auto-update for the **app**, and deliberately not for the daemon.
//!
//! See `docs/superpowers/specs/2026-08-29-client-auto-update-design.md`. The one thing to hold on to
//! while reading this file: **nothing here stops, restarts or otherwise touches `cadred`.**
//!
//! That is not an omission. `cadre daemon start` spawns detached (`crates/cadre-cli/src/control.rs`)
//! so the daemon is not this process's child and survives the app being replaced — which is what
//! makes an app update free. Stopping it, by contrast, kills every running agent session and nothing
//! adopts them back (`crates/cadre-daemon/src/durability.rs`), so that half is the user's decision,
//! made at the skew banner with a session count in front of them. An updater that quietly restarted
//! the daemon "to finish the job" would silently destroy work, and would do it at the exact moment
//! the user had been told the update was free.
//!
//! On Windows the new `cadre.exe` still lands on disk during the install: the NSIS hook in
//! `installer.nsh` renames the running one out of the way first. The old daemon keeps running from
//! the renamed file until the user restarts it.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Emitter;
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::oneshot;

/// Where update manifests are fetched from, baked in at compile time.
///
/// `option_env!`, and unset means **the updater is off** — no check, no network call, no UI. This is
/// the same boundary `CADRE_OFFICIAL_RELAY_URL` draws in `.github/workflows/installer.yml`: the
/// release workflow is what turns "a build" into "our distribution", and a fork building its own
/// installer gets a client that does not phone home to our servers. A default baked into the source
/// would make every fork's users our update traffic.
const UPDATE_FEED_URL: Option<&str> = option_env!("CADRE_UPDATE_FEED_URL");

/// The minisign public key update artifacts are verified against, baked in beside the feed.
///
/// **Both or neither.** A feed without a key is not a degraded updater, it is an unverified one, and
/// `tauri.conf.json` ships `pubkey: ""` precisely so that a half-configured release workflow cannot
/// fall back to some ambient default and start trusting whatever the feed serves. [`feed`] requires
/// the pair, so the failure mode of a missing secret is "the updater stays off", not "the updater
/// runs without signature checking".
const UPDATE_PUBKEY: Option<&str> = option_env!("CADRE_UPDATE_PUBKEY");

/// What the page renders. A flat tagged union rather than an `Option<Update>`, because "the updater
/// is switched off in this build" and "you are on the latest version" produce very different UI and
/// collapsing them into `null` loses the distinction at the boundary.
#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum UpdateStatus {
    /// No feed was compiled in. The page shows nothing at all — not "up to date", which would be a
    /// claim this build is in no position to make.
    Disabled,
    /// A feed was reachable and had nothing newer.
    Current,
    Available {
        version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        date: Option<String>,
        /// The GitHub Releases page of this version, for downloading the installer by hand when the
        /// in-app download is too slow (#1477). Derived from the artifact URL the feed serves, so a
        /// feed that is not a GitHub release gets no link rather than one to somebody else's page.
        #[serde(rename = "releasePage", skip_serializing_if = "Option::is_none")]
        release_page: Option<String>,
    },
}

/// The Releases page a GitHub release asset belongs to, or `None` for any other URL.
///
/// An asset lives at `https://github.com/<owner>/<repo>/releases/download/<tag>/<file>` and its page
/// at `…/releases/tag/<tag>`. Only that exact shape is rewritten: the link opens in the user's browser
/// with "download the installer here" next to it, so it must never point anywhere the feed did not
/// already name. The page, not the asset, because the updater's macOS artifact is an `.app.tar.gz` a
/// person cannot install by hand; the page lists the `.dmg` and `-setup.exe` beside it.
fn release_page(download_url: &tauri::Url) -> Option<String> {
    if download_url.scheme() != "https" || download_url.host_str() != Some("github.com") {
        return None;
    }
    let segments: Vec<&str> = download_url.path_segments()?.collect();
    match segments.as_slice() {
        [owner, repo, "releases", "download", tag, file]
            if [owner, repo, tag, file].iter().all(|part| !part.is_empty()) =>
        {
            Some(format!(
                "https://github.com/{owner}/{repo}/releases/tag/{tag}"
            ))
        }
        _ => None,
    }
}

/// What the page listens for while an update downloads (#1477). See [`UpdateProgress`].
pub const PROGRESS_EVENT: &str = "cadre://update-progress";

/// How often a download reports progress. A 40 MB installer arrives in thousands of chunks, and an
/// event per chunk would be an IPC message per few kilobytes for a bar that redraws at most a few
/// times a second anyway. The page derives speed and time left from these samples.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    /// Bytes are arriving; the page shows the bar and may cancel.
    Downloading,
    /// The download is complete and verified, and the platform installer has the bytes. Too late to
    /// cancel: the page hides the button.
    Installing,
}

/// One progress report. `total` is `None` when the server sent no `Content-Length`, which the page
/// shows as an unknown size rather than as a bar that never moves.
///
/// `attempt` is the id the page passed to [`cadre_update_install`], echoed so that a report
/// still in flight from a cancelled download cannot move the bar of the retry that replaced it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    attempt: String,
    phase: Phase,
    downloaded: u64,
    total: Option<u64>,
}

/// Counts bytes and decides which chunks are worth an event: the first one, so the bar appears at
/// once, and then at most one per [`PROGRESS_INTERVAL`].
#[derive(Debug, Default)]
struct Throttle {
    downloaded: u64,
    last: Option<Instant>,
}

impl Throttle {
    fn record(&mut self, chunk: usize, now: Instant) -> bool {
        self.downloaded = self.downloaded.saturating_add(chunk as u64);
        let due = self
            .last
            .is_none_or(|last| now.saturating_duration_since(last) >= PROGRESS_INTERVAL);
        if due {
            self.last = Some(now);
        }
        due
    }
}

/// How an install that *returned* ended. Success never returns — Windows exits inside the install
/// and macOS restarts right after it — so the only answer left is that the user cancelled. A failure
/// is the command's `Err`, carrying the reason the page shows beside "Retry".
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum InstallOutcome {
    Cancelled,
}

/// Where the one update the app is handling stands. One at a time: the banner has one button, and
/// two concurrent downloads of the same installer would only halve each one's speed.
enum Stage {
    /// Downloading, with the switch that cancels it.
    Downloading(oneshot::Sender<()>),
    /// The verified bytes are with the platform installer. Nothing may cancel or replace this.
    Installing,
}

/// The cancel switches, keyed by the **attempt** id the page minted for each click.
///
/// Keyed rather than global because "cancel" has to mean *the download this page started*: a page
/// that was reloaded mid-download starts a new attempt, and a late Cancel from the old one must not
/// stop the new download. The id is the page's (a UUID), not a counter here, so it also tells the
/// page which progress events are its own across a reload.
#[derive(Default)]
struct Switchboard {
    current: Option<(String, Stage)>,
    /// An attempt cancelled before its install command arrived. The page shows Cancel the moment it
    /// is clicked, and the two commands are not ordered on the way here, so a cancel can win the
    /// race; remembering it is what makes that Cancel count instead of being lost. Several, so a late
    /// cancel from an attempt that already ended cannot push out one still waiting for its install;
    /// bounded by [`EARLY_CANCELS`], oldest dropped first, because ended attempts land here too.
    cancelled_early: VecDeque<String>,
}

/// How many early cancels are remembered. Each is a click, so this is far more than can be pending.
const EARLY_CANCELS: usize = 16;

enum Begin {
    Started(oneshot::Receiver<()>),
    CancelledAlready,
}

impl Switchboard {
    /// Claim the slot for `attempt`. A download already running is **cancelled and replaced** rather
    /// than refused: the page that started it may since have been reloaded, and then it can neither
    /// see that download's progress nor reach its Cancel, so refusing would leave Retry failing
    /// until a download nobody can watch had finished. An install in progress is never replaced.
    fn begin(&mut self, attempt: &str) -> Result<Begin, String> {
        if let Some(index) = self.cancelled_early.iter().position(|id| id == attempt) {
            self.cancelled_early.remove(index);
            return Ok(Begin::CancelledAlready);
        }
        if matches!(self.current, Some((_, Stage::Installing))) {
            return Err("an update is already being installed".to_string());
        }
        let (sender, receiver) = oneshot::channel();
        if let Some((_, Stage::Downloading(previous))) = self
            .current
            .replace((attempt.to_owned(), Stage::Downloading(sender)))
        {
            let _ = previous.send(());
        }
        Ok(Begin::Started(receiver))
    }

    /// Cancel `attempt`'s download. `false` only when it is already installing — too late. An
    /// attempt this has not seen yet is remembered for [`Switchboard::begin`]; one that has already
    /// ended is remembered harmlessly, since attempt ids are never reused.
    fn cancel(&mut self, attempt: &str) -> bool {
        match self.current.take() {
            Some((owner, Stage::Downloading(sender))) if owner == attempt => {
                // The receiver may already be gone if the download ended in the same instant;
                // either way nothing is downloading any more.
                let _ = sender.send(());
                true
            }
            Some((owner, Stage::Installing)) if owner == attempt => {
                self.current = Some((owner, Stage::Installing));
                false
            }
            other => {
                self.current = other;
                if !self.cancelled_early.iter().any(|id| id == attempt) {
                    if self.cancelled_early.len() == EARLY_CANCELS {
                        self.cancelled_early.pop_front();
                    }
                    self.cancelled_early.push_back(attempt.to_owned());
                }
                true
            }
        }
    }

    /// The point of no return: move `attempt` from downloading to installing, so that a cancel
    /// arriving now is told it is too late instead of being reported as having worked, and a new
    /// attempt is refused instead of starting a second installer. `false` means the slot is no longer
    /// this attempt's — it was cancelled after the download completed, or replaced — and the install
    /// must not go ahead.
    fn start_installing(&mut self, attempt: &str) -> bool {
        match &mut self.current {
            Some((owner, stage @ Stage::Downloading(_))) if owner == attempt => {
                *stage = Stage::Installing;
                true
            }
            _ => false,
        }
    }

    /// Free the slot when `attempt`'s command ends, by whatever path — but only if it is still
    /// `attempt`'s, so a replaced command cannot clear its successor's switch on the way out.
    fn finish(&mut self, attempt: &str) {
        if matches!(&self.current, Some((owner, _)) if owner == attempt) {
            self.current = None;
        }
    }
}

static SWITCHBOARD: Mutex<Switchboard> = Mutex::new(Switchboard {
    current: None,
    cancelled_early: VecDeque::new(),
});

fn switchboard() -> MutexGuard<'static, Switchboard> {
    // Nothing holding this lock can panic midway through, but a poisoned lock must not turn the
    // cancel button into a crash either.
    SWITCHBOARD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Calls [`Switchboard::finish`] when the install command ends. Without it an early `?` would leave
/// the slot taken.
struct Finish(String);

impl Drop for Finish {
    fn drop(&mut self) {
        switchboard().finish(&self.0);
    }
}

/// An attempt id is the page's token and is echoed back in every progress event: held to a short
/// run of `[A-Za-z0-9-]`, which every UUID is.
fn check_attempt(attempt: &str) -> Result<(), String> {
    if attempt.is_empty()
        || attempt.len() > 64
        || !attempt
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("an update attempt id must be 1 to 64 letters, digits or dashes".to_string());
    }
    Ok(())
}

/// Run `work` unless `cancel` fires first, in which case `work` is **dropped** — and dropping the
/// updater's download future drops its HTTP response stream, which closes the connection. That is
/// what makes Cancel stop the download rather than hide it. A sender dropped without firing counts
/// as a cancel too: the safe reading of a switch that has gone missing is "stop".
async fn unless_cancelled<F: Future>(work: F, cancel: oneshot::Receiver<()>) -> Option<F::Output> {
    tokio::select! {
        biased;
        _ = cancel => None,
        output = work => Some(output),
    }
}

/// The compiled-in feed, as a `(url, pubkey)` pair, or `None` when this build has no updater.
///
/// Blank counts as absent. A workflow that exports an empty variable has failed to configure the
/// updater just as completely as one that exports nothing, and the quiet default is the safe
/// reading of both — the alternative is every client reporting an error on every launch because a
/// secret was renamed.
fn feed() -> Option<(&'static str, &'static str)> {
    pair(UPDATE_FEED_URL, UPDATE_PUBKEY)
}

/// [`feed`]'s whole decision, taken as arguments so it can be tested.
///
/// `feed` itself reads two compile-time constants and is therefore untestable by construction — a
/// test cannot set an `option_env!`. Splitting the rule out is what lets the interesting cases (one
/// half configured, either half blank) be pinned rather than reasoned about.
fn pair(
    url: Option<&'static str>,
    pubkey: Option<&'static str>,
) -> Option<(&'static str, &'static str)> {
    let present = |value: Option<&'static str>| value.map(str::trim).filter(|v| !v.is_empty());
    Some((present(url)?, present(pubkey)?))
}

/// Ask the feed what it has. Cheap — one JSON fetch — which is what lets [`install`] re-check
/// instead of holding an `Update` in managed state between two commands.
async fn resolve(app: &tauri::AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let Some((url, pubkey)) = feed() else {
        return Ok(None);
    };
    let endpoint = url
        .parse()
        .map_err(|err| format!("the update feed URL is not a URL: {err}"))?;
    let updater = app
        .updater_builder()
        // Both set here rather than in `tauri.conf.json`, which ships them empty. The config file is
        // committed and a fork builds from it; these two values are what make a build *ours*, and
        // they arrive from the release workflow's environment for the same reason
        // `CADRE_OFFICIAL_RELAY_URL` does.
        .pubkey(pubkey)
        .endpoints(vec![endpoint])
        .map_err(|err| format!("cannot configure the updater: {err}"))?
        .build()
        .map_err(|err| format!("cannot build the updater: {err}"))?;
    updater
        .check()
        .await
        .map_err(|err| format!("cannot reach the update feed: {err}"))
}

/// Is there a newer version? Called on launch and on a timer by the page.
///
/// Errors are returned rather than swallowed, and the page shows them *quietly*: one muted,
/// dismissible line that names the reason and says offline is the likely cause (#750). Not an alarm
/// — a feed that is unreachable because the user is on a plane is not worth interrupting them for —
/// but no longer silence either, because a broken feed that read as "no update" left people on an
/// old build with nothing to say why.
#[tauri::command]
pub async fn cadre_update_check(app: tauri::AppHandle) -> Result<UpdateStatus, String> {
    if feed().is_none() {
        return Ok(UpdateStatus::Disabled);
    }
    match resolve(&app).await? {
        None => Ok(UpdateStatus::Current),
        Some(update) => Ok(UpdateStatus::Available {
            version: update.version.clone(),
            notes: update.body.clone(),
            date: update.date.map(|date| date.to_string()),
            release_page: release_page(&update.download_url),
        }),
    }
}

/// Download the update and hand it to the platform installer.
///
/// **This call does not return on success.** On Windows Tauri exits the app inside the install
/// step, and on macOS it is restarted right after it. What *can* come back is a cancel
/// ([`InstallOutcome::Cancelled`]) or an error, so the page must treat invoking this as a commit
/// point and not, say, expect to render a completion toast.
///
/// It re-checks rather than reusing the `Update` from [`cadre_update_check`]. Holding one in managed
/// state would save a few hundred milliseconds of JSON fetch and buy a whole class of staleness bug:
/// the app can sit open for days between the check and the click, and an `Update` captured then
/// names an artifact the feed may since have replaced. Re-resolving means the bytes installed are
/// the ones the feed is serving *now*.
///
/// # Progress and cancel (#1477)
///
/// `download_and_install` is split into its two halves — `Update::download`, then `Update::install`
/// — which is exactly what it does internally, signature check included (`download` verifies before
/// it returns the bytes). The split is what makes the download cancellable: it runs under
/// [`unless_cancelled`] against the switch [`cadre_update_cancel`] fires, while the install, which
/// cannot be stopped halfway safely, runs only once [`Switchboard::start_installing`] has taken that
/// switch away. Chunks are reported as [`PROGRESS_EVENT`]s, throttled by [`Throttle`].
///
/// The daemon is left alone. See the module note.
#[tauri::command]
pub async fn cadre_update_install(
    app: tauri::AppHandle,
    attempt: String,
) -> Result<InstallOutcome, String> {
    check_attempt(&attempt)?;
    let begun = switchboard().begin(&attempt)?;
    let cancel = match begun {
        Begin::CancelledAlready => return Ok(InstallOutcome::Cancelled),
        Begin::Started(cancel) => cancel,
    };
    let _finish = Finish(attempt.clone());
    let report = |phase: Phase, downloaded: u64, total: Option<u64>| {
        let _ = app.emit(
            PROGRESS_EVENT,
            UpdateProgress {
                attempt: attempt.clone(),
                phase,
                downloaded,
                total,
            },
        );
    };
    let work = async {
        let Some(update) = resolve(&app).await? else {
            // Not an error the user caused: they clicked a button that was correct when it rendered
            // and the feed moved under them. Saying so beats a silent no-op.
            return Err(
                "there is no update to install — the feed no longer offers one".to_string(),
            );
        };
        report(Phase::Downloading, 0, None);
        let mut throttle = Throttle::default();
        // The signature is checked inside `download`, before it returns the bytes — the same check
        // `download_and_install` ran, because that is all it ever called.
        let bytes = update
            .download(
                |chunk, total| {
                    if throttle.record(chunk, Instant::now()) {
                        report(Phase::Downloading, throttle.downloaded, total);
                    }
                },
                || {},
            )
            .await
            .map_err(|err| format!("the update could not be downloaded: {err}"))?;
        Ok((update, bytes))
    };
    let (update, bytes) = match unless_cancelled(work, cancel).await {
        None => return Ok(InstallOutcome::Cancelled),
        Some(result) => result?,
    };
    if !switchboard().start_installing(&attempt) {
        return Ok(InstallOutcome::Cancelled);
    }
    report(
        Phase::Installing,
        bytes.len() as u64,
        Some(bytes.len() as u64),
    );
    update
        .install(&bytes)
        .map_err(|err| format!("the update could not be installed: {err}"))?;

    // Only reached on macOS: on Windows Tauri has already terminated this process above.
    //
    // Without this the button's promise is false on exactly one platform. `install` replaces the
    // `.app` bundle in place and returns, leaving the *old* code still running with the new version
    // on disk — so a user who clicked "Install and restart" would see nothing happen, and would keep
    // seeing the update offered until they quit by hand. Raised by an independent review, which
    // caught the label and the behaviour disagreeing.
    //
    // Safe for the daemon, which is the thing worth checking before restarting anything here: it is
    // detached rather than a child of this process, so it is untouched by the app exiting and every
    // running session survives.
    app.restart();
}

/// Stop the update download the page started as `attempt` (#1477). `false` when it is too late — the
/// download finished and is being installed. A cancel that arrives before its install command is
/// honoured when that command does. See [`Switchboard`].
#[tauri::command]
pub fn cadre_update_cancel(attempt: String) -> Result<bool, String> {
    check_attempt(&attempt)?;
    Ok(switchboard().cancel(&attempt))
}

#[cfg(test)]
mod tests {
    use super::{
        check_attempt, pair, release_page, unless_cancelled, Begin, Phase, Switchboard, Throttle,
        UpdateProgress, UpdateStatus, PROGRESS_INTERVAL,
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// The default build must be inert. A fork that compiles this tree without the release
    /// workflow's environment gets a client that never contacts our servers — the property
    /// `CADRE_OFFICIAL_RELAY_URL` already establishes for sign-in, applied to update traffic.
    #[test]
    fn no_configuration_means_no_updater() {
        assert_eq!(pair(None, None), None);
    }

    /// **Half a configuration must not arm the updater.** This is the one that matters: a feed with
    /// no public key would be an updater that fetches an installer and runs it without verifying who
    /// signed it. The safe direction when a secret is missing or misspelled in CI is *off*.
    #[test]
    fn a_feed_without_a_key_is_refused() {
        assert_eq!(pair(Some("https://example.com/latest.json"), None), None);
    }

    /// The mirror of the above. A key with no feed cannot do harm, but it is equally a misconfigured
    /// workflow, and answering "on" for it would leave the updater pointed at the empty endpoint list
    /// in `tauri.conf.json`.
    #[test]
    fn a_key_without_a_feed_is_refused() {
        assert_eq!(pair(None, Some("dW50cnVzdGVk")), None);
    }

    /// A whitespace-only value is a workflow that exported an empty secret, which is a failure to
    /// configure rather than a configuration. Treating it as present would turn a CI typo into a
    /// visible error on every user's launch instead of the quiet default.
    #[test]
    fn blank_values_count_as_absent() {
        assert_eq!(pair(Some("   "), Some("dW50cnVzdGVk")), None);
        assert_eq!(
            pair(Some("https://example.com/latest.json"), Some("  ")),
            None
        );
    }

    /// Both present, and the values are handed on trimmed — a trailing newline is what a shell
    /// `$(cat key.pub)` produces, and it must not reach the signature verifier.
    #[test]
    fn both_present_arms_the_updater_and_trims() {
        assert_eq!(
            pair(
                Some(" https://example.com/latest.json\n"),
                Some(" dW50cnVzdGVk\n")
            ),
            Some(("https://example.com/latest.json", "dW50cnVzdGVk")),
        );
    }

    /// `disabled` and `current` must stay distinguishable on the wire. Collapsing them is the
    /// tempting simplification and it makes a build with no feed claim to be up to date.
    /// The manual-download link reaches the page under the name it reads, and is left out when absent.
    #[test]
    fn the_release_page_is_sent_as_release_page() {
        let with = serde_json::to_value(UpdateStatus::Available {
            version: "0.2.24".into(),
            notes: None,
            date: None,
            release_page: Some("https://github.com/o/r/releases/tag/v0.2.24".into()),
        })
        .expect("serialize");
        assert_eq!(
            with["releasePage"],
            "https://github.com/o/r/releases/tag/v0.2.24"
        );
        let without = serde_json::to_value(UpdateStatus::Available {
            version: "0.2.24".into(),
            notes: None,
            date: None,
            release_page: None,
        })
        .expect("serialize");
        assert!(without.get("releasePage").is_none(), "{without}");
    }

    #[test]
    fn disabled_is_not_the_same_answer_as_current() {
        let disabled = serde_json::to_string(&UpdateStatus::Disabled).expect("serialize");
        let current = serde_json::to_string(&UpdateStatus::Current).expect("serialize");
        assert_ne!(disabled, current);
        assert!(disabled.contains("disabled"), "{disabled}");
        assert!(current.contains("current"), "{current}");
    }

    fn url(text: &str) -> tauri::Url {
        tauri::Url::parse(text).expect("url")
    }

    /// The asset URL the release workflow publishes becomes its version's Releases page (#1477).
    #[test]
    fn a_github_release_asset_maps_to_its_release_page() {
        assert_eq!(
            release_page(&url(
                "https://github.com/AlayaGear/gear-cadre-releases/releases/download/v0.2.23/Gear.Cadre_0.2.23_x64-setup.exe"
            ))
            .as_deref(),
            Some("https://github.com/AlayaGear/gear-cadre-releases/releases/tag/v0.2.23"),
        );
    }

    /// Anything that is not exactly a GitHub release asset gets no link: the page labels it "download
    /// the installer here", so it must not lead anywhere the feed did not name.
    #[test]
    fn anything_else_gets_no_release_page() {
        for other in [
            "https://cdn.example.com/AlayaGear/x/releases/download/v1/file.exe",
            "http://github.com/AlayaGear/x/releases/download/v1/file.exe",
            "https://github.com/AlayaGear/x/releases/latest",
            "https://github.com/AlayaGear/x/releases/download/v1/",
            "https://github.com.evil.example/AlayaGear/x/releases/download/v1/f.exe",
            "https://github.com/AlayaGear/x/archive/download/v1/f.exe",
        ] {
            assert_eq!(release_page(&url(other)), None, "{other}");
        }
    }

    /// The first chunk reports at once, later ones at most once per interval, and the count is of
    /// every byte whether or not its chunk was reported.
    #[test]
    fn progress_is_throttled_but_counts_every_byte() {
        let start = Instant::now();
        let mut throttle = Throttle::default();
        assert!(throttle.record(1000, start));
        assert!(!throttle.record(1000, start + Duration::from_millis(100)));
        assert!(!throttle.record(1000, start + PROGRESS_INTERVAL - Duration::from_millis(1)));
        assert!(throttle.record(1000, start + PROGRESS_INTERVAL));
        assert_eq!(throttle.downloaded, 4000);
    }

    /// An unknown size goes over the wire as `null`, which is what the page reads as "unknown".
    #[test]
    fn an_unknown_total_is_sent_as_null() {
        let json = serde_json::to_value(UpdateProgress {
            attempt: "a-1".into(),
            phase: Phase::Downloading,
            downloaded: 42,
            total: None,
        })
        .expect("serialize");
        assert_eq!(
            json,
            serde_json::json!({"attempt": "a-1", "phase": "downloading", "downloaded": 42, "total": null})
        );
    }

    /// A future that records being dropped, standing in for the download.
    struct Download(Arc<AtomicBool>);
    impl Drop for Download {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    /// **Cancel stops the download, it does not hide it.** The download future is dropped — which for
    /// the updater drops the HTTP response stream — and the race answers `None`.
    #[test]
    fn cancelling_drops_the_download() {
        let dropped = Arc::new(AtomicBool::new(false));
        let guard = Download(dropped.clone());
        let work = async move {
            let _guard = guard;
            std::future::pending::<()>().await;
        };
        let (sender, receiver) = tokio::sync::oneshot::channel();
        sender.send(()).expect("send");
        let outcome = tauri::async_runtime::block_on(unless_cancelled(work, receiver));
        assert_eq!(outcome, None);
        assert!(
            dropped.load(Ordering::SeqCst),
            "the download future was not dropped"
        );
    }

    /// Without a cancel, the work's answer comes through untouched.
    #[test]
    fn an_uncancelled_download_finishes() {
        let (_sender, receiver) = tokio::sync::oneshot::channel::<()>();
        let outcome = tauri::async_runtime::block_on(unless_cancelled(async { 7 }, receiver));
        assert_eq!(outcome, Some(7));
    }

    fn started(board: &mut Switchboard, attempt: &str) -> tokio::sync::oneshot::Receiver<()> {
        match board.begin(attempt).expect("begin") {
            Begin::Started(receiver) => receiver,
            Begin::CancelledAlready => panic!("{attempt} was already cancelled"),
        }
    }

    /// Cancel reaches the download it names, and the slot frees itself when the command ends.
    #[test]
    fn cancel_stops_its_own_download() {
        let mut board = Switchboard::default();
        let mut receiver = started(&mut board, "a");
        assert!(board.cancel("a"));
        assert!(
            receiver.try_recv().is_ok(),
            "the cancel did not reach the download"
        );
        board.finish("a");
        assert!(board.current.is_none());
    }

    /// Once installing, a cancel is refused rather than reported as having worked, and a new attempt
    /// cannot start a second installer beside the first.
    #[test]
    fn nothing_cancels_or_replaces_an_install() {
        let mut board = Switchboard::default();
        let _receiver = started(&mut board, "a");
        assert!(board.start_installing("a"));
        assert!(!board.cancel("a"), "too late to cancel once installing");
        assert!(
            board.begin("b").is_err(),
            "a second installer must be refused"
        );
        board.finish("a");
        let _receiver = started(&mut board, "b");
    }

    /// A cancel that lands after the download but before the install stops the install.
    #[test]
    fn a_cancel_after_the_download_stops_the_install() {
        let mut board = Switchboard::default();
        let _receiver = started(&mut board, "a");
        assert!(board.cancel("a"));
        assert!(!board.start_installing("a"));
    }

    /// The commands are not ordered on the way to the host, so Cancel can arrive before the install
    /// it cancels. It must still count.
    #[test]
    fn a_cancel_that_arrives_first_still_counts() {
        let mut board = Switchboard::default();
        assert!(board.cancel("a"));
        assert!(matches!(board.begin("a"), Ok(Begin::CancelledAlready)));
        assert!(board.current.is_none());
        let _receiver = started(&mut board, "a");
    }

    /// A new attempt (a reloaded page's Retry) cancels and replaces a download still running; the old
    /// command's exit does not clear the new switch, and a late Cancel from the old page does not
    /// stop the new download.
    #[test]
    fn a_new_attempt_replaces_a_download_and_old_cancels_miss_it() {
        let mut board = Switchboard::default();
        let mut first = started(&mut board, "a");
        let mut second = started(&mut board, "b");
        assert!(
            first.try_recv().is_ok(),
            "the replaced download was not cancelled"
        );
        board.finish("a");
        assert!(
            !board.start_installing("a"),
            "a replaced install must not go ahead"
        );
        board.cancel("a");
        assert!(
            second.try_recv().is_err(),
            "the old page's cancel stopped the new download"
        );
        assert!(board.start_installing("b"));
    }

    /// A late cancel from an attempt that already ended must not push out an early cancel still
    /// waiting for its install, nor touch an unrelated download.
    #[test]
    fn a_stale_cancel_does_not_erase_an_early_one() {
        let mut board = Switchboard::default();
        let mut running = started(&mut board, "c");
        assert!(board.cancel("b"));
        assert!(board.cancel("a"));
        assert!(
            running.try_recv().is_err(),
            "an unrelated download was cancelled"
        );
        assert!(matches!(board.begin("b"), Ok(Begin::CancelledAlready)));
    }

    #[test]
    fn attempt_ids_are_short_tokens() {
        assert!(check_attempt("3f2b8c1e-9a4d-4c7e-8f1a-2b3c4d5e6f70").is_ok());
        for bad in ["", "a b", "../x", &"a".repeat(65)] {
            assert!(check_attempt(bad).is_err(), "{bad:?}");
        }
    }
}
