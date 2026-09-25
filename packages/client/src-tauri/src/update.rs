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

use serde::Serialize;
use tauri_plugin_updater::UpdaterExt;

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
    },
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
        }),
    }
}

/// Download the update and hand it to the platform installer.
///
/// **This call does not return on Windows.** Tauri exits the app itself before the install step, so
/// everything after `download_and_install` is macOS-only in practice. The page must therefore treat
/// invoking this as a commit point and not, say, expect to render a completion toast.
///
/// It re-checks rather than reusing the `Update` from [`cadre_update_check`]. Holding one in managed
/// state would save a few hundred milliseconds of JSON fetch and buy a whole class of staleness bug:
/// the app can sit open for days between the check and the click, and an `Update` captured then
/// names an artifact the feed may since have replaced. Re-resolving means the bytes installed are
/// the ones the feed is serving *now*.
///
/// The daemon is left alone. See the module note.
#[tauri::command]
pub async fn cadre_update_install(app: tauri::AppHandle) -> Result<(), String> {
    let Some(update) = resolve(&app).await? else {
        // Not an error the user caused: they clicked a button that was correct when it rendered and
        // the feed moved under them. Saying so beats a silent no-op.
        return Err("there is no update to install — the feed no longer offers one".to_string());
    };
    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|err| format!("the update could not be installed: {err}"))?;

    // Only reached on macOS: on Windows Tauri has already terminated this process above.
    //
    // Without this the button's promise is false on exactly one platform. `download_and_install`
    // replaces the `.app` bundle in place and returns, leaving the *old* code still running with the
    // new version on disk — so a user who clicked "Install and restart" would see nothing happen,
    // and would keep seeing the update offered until they quit by hand. Raised by an independent
    // review, which caught the label and the behaviour disagreeing.
    //
    // Safe for the daemon, which is the thing worth checking before restarting anything here: it is
    // detached rather than a child of this process, so it is untouched by the app exiting and every
    // running session survives.
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::{pair, UpdateStatus};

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
    #[test]
    fn disabled_is_not_the_same_answer_as_current() {
        let disabled = serde_json::to_string(&UpdateStatus::Disabled).expect("serialize");
        let current = serde_json::to_string(&UpdateStatus::Current).expect("serialize");
        assert_ne!(disabled, current);
        assert!(disabled.contains("disabled"), "{disabled}");
        assert!(current.contains("current"), "{current}");
    }
}
