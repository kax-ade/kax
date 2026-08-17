//! The one state root, and the three files under it the daemon reads at boot.
//!
//! Ports `pair.ts`'s `defaultConfigDir` / `readBindings` / `readUserConfig`, `host.ts`'s
//! `readMirrorConfig`, and `daemon-control/paths.ts`. There is no `CADRE_HOME` and no registry
//! directory: bindings, the lock, the logs and the config all live under
//! `CADRE_CONFIG_DIR ?? ~/.cadre` (bundled-daemon design §7.1).
//!
//! # One rule every reader here obeys
//!
//! **An unreadable or invalid config file falls back to the default and logs; it never stops the
//! daemon from starting.** That is `readMirrorConfig`'s behaviour and `readBindings`' behaviour,
//! and it is the right one for a process whose job is to be reachable: a daemon that refuses to
//! boot over a malformed optional file is a daemon a user cannot log into to fix the file. The
//! exception is `daemon.lock`, which is a data-integrity guard rather than a preference — see
//! [`crate::lock`].
//!
//! `serde` with `#[serde(default)]` and `Option` fields is the whole of what zod was doing here:
//! every field is optional, unknown keys are ignored, and a wrong *type* fails the parse rather
//! than coercing. That last part matters — `{"mirror": {"enabled": "false"}}` must not read as
//! `true`, which a truthiness check would give.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// `CADRE_CONFIG_DIR ?? ~/.cadre`.
#[must_use]
pub fn default_config_dir() -> PathBuf {
    match std::env::var("CADRE_CONFIG_DIR") {
        Ok(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => cadre_daemon_support::home::home_dir().join(".cadre"),
    }
}

/// Create the state dir if it is missing.
///
/// The TypeScript passes `mode: 0o700` so a state dir the daemon created is not world-readable;
/// `std::fs` has no mode argument on Windows and this port is developed there, so the permission is
/// applied through `std::os::unix` where it exists and skipped where the concept does not. Recorded
/// rather than silently dropped: the lock file and `user.json` carry secrets, and on Unix the
/// directory mode is part of what protects them.
///
/// # Errors
///
/// Propagates the create failure — this one *is* fatal, because everything below needs the
/// directory.
pub fn ensure_state_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[must_use]
pub fn log_dir(dir: &Path) -> PathBuf {
    dir.join("logs")
}

#[must_use]
pub fn log_path(dir: &Path) -> PathBuf {
    log_dir(dir).join("daemon.log")
}

#[must_use]
pub fn lock_path(dir: &Path) -> PathBuf {
    dir.join("daemon.lock")
}

#[must_use]
pub fn config_path(dir: &Path) -> PathBuf {
    dir.join("config.json")
}

/// `~/.cadre/config.json`'s optional `mirror` section.
///
/// Field names are the TypeScript's, which is why they are `camelCase` here: this is a file a user
/// may already have on disk, written by the Node daemon. A rename would be a silent
/// reset-to-defaults for every existing installation.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MirrorConfig {
    pub enabled: Option<bool>,
    pub freshness_hours: Option<f64>,
    pub max_live_mirrors: Option<usize>,
    pub max_listed_mirrors: Option<usize>,
    pub backfill_bytes: Option<u64>,
    pub rescan_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct CadreConfig {
    mirror: Option<MirrorConfig>,
}

/// Read the mirror section. A missing, unreadable or invalid file yields every default.
#[must_use]
pub fn read_mirror_config(state_dir: &Path) -> MirrorConfig {
    let Ok(raw) = std::fs::read_to_string(config_path(state_dir)) else {
        return MirrorConfig::default();
    };
    match serde_json::from_str::<CadreConfig>(&raw) {
        Ok(config) => config.mirror.unwrap_or_default(),
        Err(err) => {
            eprintln!("[cadre] config.json is invalid ({err}) -- ignoring it and using mirror defaults");
            MirrorConfig::default()
        }
    }
}

/// A scratch file **no other writer can be using**: `config.json.<pid>.<n>.tmp`.
///
/// Both halves are load-bearing. The pid separates two processes — a `cadre daemon mirror` in a
/// terminal and the desktop app's own call to it are different processes writing the same state
/// directory. The counter separates two writes within one process, which is what a GUI produces
/// when a switch is clicked twice. Without either, the "corrupt file is impossible" guarantee
/// [`set_mirror_enabled`] documents is false: the loser's truncated scratch is what the winner's
/// `rename` would publish as `config.json`.
///
/// Not a random name: the pid and a counter are enough to be unique among live writers, and a
/// predictable one leaves an abandoned scratch file identifiable rather than anonymous litter.
fn scratch_path(path: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    // `with_extension` replaces `json`, so this reads `config.json.1234.0.tmp` — the target's name
    // with a suffix, never a different stem that a reader could mistake for a second config.
    path.with_extension(format!("json.{}.{seq}.tmp", std::process::id()))
}

/// Set (or clear) `mirror.enabled` in `config.json`, leaving every other key alone.
///
/// This is the write half of [`read_mirror_config`], and the only supported way to change the mirror
/// switch other than editing the file by hand — which is what the desktop toggle and
/// `cadre daemon mirror` both call. Three rules it holds, each of them a defect avoided:
///
/// - **It patches, it does not re-serialise.** Writing a `MirrorConfig` over the file would reset
///   every tuning key the caller did not name and drop unrelated top-level sections. So the document
///   is parsed as `serde_json::Value` and one key is replaced.
/// - **`None` removes the key** rather than writing `null`. Absence is the spelling that means "the
///   default", and the default is mirroring *on*.
/// - **An unparseable file is refused, never overwritten.** `read_mirror_config` ignores a broken
///   file so the daemon still boots; a write must not silently delete what the user was writing.
///
/// The file is not secret (no key material has ever lived in it), so it is written with the ordinary
/// mode rather than through `write_private_json`'s `0o600`.
///
/// # Errors
///
/// `InvalidData` when the existing file is not a JSON object, or its `mirror` key is not one; the
/// underlying `io::Error` when the directory or the file cannot be written.
pub fn set_mirror_enabled(state_dir: &Path, enabled: Option<bool>) -> std::io::Result<PathBuf> {
    let path = config_path(state_dir);
    let invalid = |what: &str| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("{} {what}; fix it by hand and try again", path.display()),
        )
    };
    let mut document = match std::fs::read_to_string(&path) {
        Ok(raw) if raw.trim().is_empty() => serde_json::Value::Object(serde_json::Map::new()),
        Ok(raw) => serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|err| invalid(&format!("is not valid JSON ({err})")))?,
        // A missing file is the ordinary first write, not a failure. Anything else (a directory in
        // the way, a permission problem) is reported rather than papered over with an empty document
        // that the write below would then put on disk.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            serde_json::Value::Object(serde_json::Map::new())
        }
        Err(err) => return Err(err),
    };
    let root = document.as_object_mut().ok_or_else(|| invalid("is not a JSON object"))?;
    let mirror = root
        .entry("mirror")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    let section = mirror
        .as_object_mut()
        .ok_or_else(|| invalid("has a `mirror` key that is not an object"))?;
    match enabled {
        Some(value) => {
            section.insert("enabled".to_string(), serde_json::Value::Bool(value));
        }
        None => {
            section.remove("enabled");
        }
    }
    std::fs::create_dir_all(state_dir)?;
    let json = serde_json::to_string_pretty(&document)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    // Written to a sibling and **renamed over** the target rather than truncated in place. A write
    // interrupted by a crash or a full disk would otherwise leave a half-written `config.json`,
    // which the next daemon boot reads as "invalid — use the defaults", silently discarding every
    // setting in it. `rename` within one directory replaces atomically on both platforms this ships
    // on. A trailing newline, because this is a file people open in an editor.
    //
    // What this does **not** do is lock: two writers racing still means last-write-wins on the
    // document each of them read. That is a human toggling the same switch in two places at the
    // same second, and the cost is one lost keystroke rather than a corrupt file — a lock file
    // guarding a preferences file is machinery with its own failure modes (a stale lock is a
    // setting nobody can change). That claim depends entirely on [`scratch_path`] giving each
    // writer its own file: a shared one puts the corruption straight back, because one writer's
    // truncated-and-half-rewritten scratch is what the other's `rename` would publish.
    let scratch = scratch_path(&path);
    std::fs::write(&scratch, format!("{json}\n"))?;
    if let Err(err) = std::fs::rename(&scratch, &path) {
        let _ = std::fs::remove_file(&scratch);
        return Err(err);
    }
    Ok(path)
}

impl MirrorConfig {
    /// Apply this file's overrides to `cadre-daemon-support`'s tuning defaults.
    ///
    /// `MirrorTuning` was shaped for exactly this (its docs say so), so the merge is field-wise and
    /// there is nothing to translate but the units: the config says *hours* for freshness and
    /// *milliseconds* for the rescan interval, because those are the units a human writes.
    #[must_use]
    pub fn tuning(&self) -> cadre_daemon_support::mirror::MirrorTuning {
        let mut tuning = cadre_daemon_support::mirror::MirrorTuning::default();
        if let Some(hours) = self.freshness_hours.filter(|h| *h > 0.0) {
            tuning.freshness = Duration::from_secs_f64(hours * 3600.0);
        }
        if let Some(ms) = self.rescan_ms.filter(|ms| *ms > 0) {
            tuning.rescan = Duration::from_millis(ms);
        }
        if let Some(bytes) = self.backfill_bytes {
            tuning.backfill_bytes = Some(bytes);
        }
        if let Some(max) = self.max_listed_mirrors.filter(|m| *m > 0) {
            tuning.max_listed_mirrors = max;
        }
        tuning
    }
}

/// One relay binding — `bindings/<bindingId>.json`.
///
/// The field order is `pair.ts:206-213`'s object literal rather than this module's reading order,
/// because `Serialize` writes declaration order and `JSON.stringify` writes insertion order: a
/// binding written by one CLI and one written by the other should be the same bytes, not merely
/// the same JSON.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub binding_id: String,
    pub relay_url: String,
    pub machine_id: String,
    pub public_key: String,
    /// Never logged, never put in `daemon.info` (§7.3: ids and URLs only).
    pub secret_key: String,
    #[serde(default)]
    pub workspace_id: String,
}

/// `user.json` — this machine's *human* identity, used only to authenticate archive uploads.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserConfig {
    pub relay_url: String,
    pub user_id: String,
    pub public_key: String,
    pub secret_key: String,
    pub display_name: String,
}

#[must_use]
pub fn user_config_path(config_dir: &Path) -> PathBuf {
    config_dir.join("user.json")
}

#[must_use]
pub fn read_user_config(config_dir: &Path) -> Option<UserConfig> {
    let raw = std::fs::read_to_string(user_config_path(config_dir)).ok()?;
    match serde_json::from_str(&raw) {
        Ok(config) => Some(config),
        Err(err) => {
            eprintln!("[cadre] user.json is invalid ({err}) -- ignoring it");
            None
        }
    }
}

/// `writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 })`.
///
/// The mode is applied through `std::os::unix` where the concept exists and skipped where it does
/// not, exactly as [`ensure_state_dir`] does — and it is applied at **create** time, because that
/// is the only moment `writeFileSync`'s `mode` applies too. A file that already exists keeps
/// whatever mode it has, in both implementations.
fn write_private_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(value)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    std::io::Write::write_all(&mut file, json.as_bytes())
}

/// Persist `user.json`, creating the config dir if it is missing — `pair.ts:268-270`.
///
/// `create_dir_all` rather than [`ensure_state_dir`]: `runDeviceLogin` passes no `mode` to its
/// `mkdirSync`, so a config dir created by a first login is `0o755` on Unix and only the file
/// inside it is `0o600`. Reproduced rather than tightened — the two CLIs write the same machine's
/// state dir until PR 7, and one of them silently changing its permissions is a difference an
/// operator would meet as a puzzle.
///
/// # Errors
///
/// Propagates the directory or file write failure. The caller reports it; there is no useful
/// fallback for "the identity could not be saved" other than saying so.
pub fn write_user_config(config_dir: &Path, config: &UserConfig) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(config_dir)?;
    let path = user_config_path(config_dir);
    write_private_json(&path, config)?;
    Ok(path)
}

#[must_use]
pub fn binding_path(config_dir: &Path, binding_id: &str) -> PathBuf {
    config_dir.join("bindings").join(format!("{binding_id}.json"))
}

/// `appendBinding` — one file per binding, named by its id.
///
/// "Append" is the TypeScript's word and describes the *set*, not the file: an enrolment against a
/// relay this machine already has a binding for overwrites that one file and leaves every other
/// binding alone.
///
/// # Errors
///
/// Propagates the directory or file write failure.
pub fn append_binding(config_dir: &Path, binding: &Binding) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(config_dir.join("bindings"))?;
    let path = binding_path(config_dir, &binding.binding_id);
    write_private_json(&path, binding)?;
    Ok(path)
}

/// Every configured binding, sorted by id.
///
/// **The legacy single-`relay.json` fallback is ported**, because it is not legacy on disk: a
/// machine paired before the multi-binding split still has one, and `readBindings` synthesises a
/// binding id for it with `sha256(relayUrl|machineId)[..12]`. Dropping the fallback would silently
/// un-pair those machines — the daemon would start, advertise nothing, and look healthy.
///
/// The synthesised id is **not** reproduced here: computing it needs sha2, which this crate does
/// not otherwise link, and a *wrong* id is worse than none (it would advertise a second identity to
/// the relay for a machine that already has one). A `relay.json` with no `bindings/` directory is
/// therefore reported as a configuration the Rust daemon declines to use, loudly, rather than
/// answered with a guess. Stated in the message the operator sees.
#[must_use]
pub fn read_bindings(config_dir: &Path) -> Vec<Binding> {
    let mut bindings: Vec<Binding> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(config_dir.join("bindings")) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else { continue };
            match serde_json::from_str::<Binding>(&raw) {
                Ok(binding) => bindings.push(binding),
                Err(err) => eprintln!("[cadre] {} is invalid ({err}) -- ignoring it", path.display()),
            }
        }
    }
    if bindings.is_empty() && config_dir.join("relay.json").exists() {
        eprintln!(
            "[cadre] {} holds a pre-multi-binding relay.json and no bindings/ directory. This \
             daemon does not synthesise the binding id for it; re-run `cadre login` to write a \
             bindings/ entry. Starting without a relay uplink.",
            config_dir.display()
        );
    }
    bindings.sort_by(|a, b| a.binding_id.cmp(&b.binding_id));
    bindings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-paths-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn an_absent_config_file_is_every_default() {
        let dir = temp_dir("absent");
        assert_eq!(read_mirror_config(&dir), MirrorConfig::default());
        assert_eq!(read_mirror_config(&dir).tuning(), cadre_daemon_support::mirror::MirrorTuning::default());
    }

    #[test]
    fn an_invalid_config_file_is_every_default_rather_than_a_refusal_to_start() {
        let dir = temp_dir("invalid");
        std::fs::write(config_path(&dir), "{ not json").expect("write");
        assert_eq!(read_mirror_config(&dir), MirrorConfig::default());
    }

    #[test]
    fn a_string_false_does_not_read_as_enabled() {
        // The coercion a truthiness check would make: `"false"` is a non-empty string. A typed
        // parse rejects the whole file instead, which lands on the default — mirroring *on*, the
        // same answer the user would have got by not writing the key at all.
        let dir = temp_dir("coercion");
        std::fs::write(config_path(&dir), r#"{"mirror":{"enabled":"false"}}"#).expect("write");
        assert_eq!(read_mirror_config(&dir).enabled, None);
    }

    #[test]
    fn the_mirror_section_overrides_only_what_it_names() {
        let dir = temp_dir("override");
        std::fs::write(
            config_path(&dir),
            r#"{"mirror":{"enabled":false,"freshnessHours":2,"rescanMs":5000,"maxListedMirrors":7}}"#,
        )
        .expect("write");
        let config = read_mirror_config(&dir);
        assert_eq!(config.enabled, Some(false));
        let tuning = config.tuning();
        assert_eq!(tuning.freshness, Duration::from_secs(7200));
        assert_eq!(tuning.rescan, Duration::from_millis(5000));
        assert_eq!(tuning.max_listed_mirrors, 7);
        // Untouched keys keep the crate's defaults rather than becoming zero.
        let defaults = cadre_daemon_support::mirror::MirrorTuning::default();
        assert_eq!(tuning.idle, defaults.idle);
        assert_eq!(tuning.poll, defaults.poll);
        assert_eq!(tuning.backfill_bytes, defaults.backfill_bytes);
    }

    #[test]
    fn writing_the_mirror_switch_creates_the_file_and_reads_back() {
        let dir = temp_dir("write-mirror-new");
        let path = set_mirror_enabled(&dir, Some(false)).expect("write");
        assert_eq!(path, config_path(&dir));
        assert_eq!(read_mirror_config(&dir).enabled, Some(false));
        set_mirror_enabled(&dir, Some(true)).expect("write again");
        assert_eq!(read_mirror_config(&dir).enabled, Some(true));
    }

    #[test]
    fn writing_the_mirror_switch_keeps_every_other_key_in_the_file() {
        // The defect this exists to prevent: a UI toggle that serialises `MirrorConfig` over the
        // file would reset `freshnessHours`, `maxLiveMirrors` and anything a later version adds to
        // `null`, and would drop unrelated top-level sections outright. So the write is a *patch* of
        // the parsed document, not a re-serialisation of the section this crate happens to know.
        let dir = temp_dir("write-mirror-preserve");
        std::fs::write(
            config_path(&dir),
            r#"{"mirror":{"freshnessHours":2,"rescanMs":5000},"somethingElse":{"keep":true}}"#,
        )
        .expect("write");
        set_mirror_enabled(&dir, Some(false)).expect("patch");

        let config = read_mirror_config(&dir);
        assert_eq!(config.enabled, Some(false));
        assert_eq!(config.freshness_hours, Some(2.0));
        assert_eq!(config.rescan_ms, Some(5000));
        let raw = std::fs::read_to_string(config_path(&dir)).expect("read");
        let value: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(value["somethingElse"]["keep"], serde_json::Value::Bool(true));
    }

    #[test]
    fn no_two_writers_share_a_scratch_file() {
        // The defect a fixed `config.json.tmp` reintroduces, and the reason the rename exists: two
        // writers on one scratch path means B can be halfway through rewriting the file A is about
        // to rename over `config.json`, so the target lands holding B's half-written document. The
        // name therefore carries the process and a counter within it — the two axes a second writer
        // can differ on.
        let path = config_path(Path::new("C:/Users/dev/.cadre"));
        let first = scratch_path(&path);
        let second = scratch_path(&path);
        assert_ne!(first, second, "two writes in one process reused a scratch path");
        for scratch in [&first, &second] {
            let name = scratch.file_name().expect("name").to_string_lossy().into_owned();
            assert!(name.starts_with("config.json."), "{name}");
            assert!(name.ends_with(".tmp"), "{name}");
            assert!(name.contains(&std::process::id().to_string()), "no pid in {name}");
            assert_ne!(*scratch, path, "the scratch file is the target");
        }
    }

    #[test]
    fn the_write_lands_whole_and_leaves_no_scratch_file_behind() {
        // The write goes to a sibling temp file and is *renamed* over the target, so a crash or a
        // full disk leaves the old config intact rather than a half-written one — `config.json` is
        // read at every daemon boot, and a truncated one would read as "no configuration at all".
        // What a test can check afterwards is that the rename happened and took the scratch file
        // with it; the crash itself is not something this suite can stage, so atomicity rests on
        // `rename` rather than on a test here.
        let dir = temp_dir("write-mirror-atomic");
        set_mirror_enabled(&dir, Some(false)).expect("write");
        assert_eq!(read_mirror_config(&dir).enabled, Some(false), "the scratch file was never renamed");
        let names: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["config.json".to_string()], "a scratch file survived");
    }

    #[test]
    fn clearing_the_mirror_switch_removes_the_key_rather_than_writing_null() {
        // Back to the default, which is *on*. `null` would parse as `Some(None)` in some readers and
        // as an error in others; absence is the one spelling every reader already agrees on.
        let dir = temp_dir("write-mirror-clear");
        set_mirror_enabled(&dir, Some(false)).expect("write");
        set_mirror_enabled(&dir, None).expect("clear");
        assert_eq!(read_mirror_config(&dir).enabled, None);
        let raw = std::fs::read_to_string(config_path(&dir)).expect("read");
        assert!(!raw.contains("enabled"), "the key survived as a literal: {raw}");
    }

    #[test]
    fn an_invalid_config_file_is_refused_by_the_writer_rather_than_overwritten() {
        // `read_mirror_config` ignores a broken file because a daemon must still boot. A *write* has
        // the opposite duty: overwriting would silently destroy whatever the user was trying to
        // express, so the toggle reports that the file needs fixing by hand.
        let dir = temp_dir("write-mirror-invalid");
        std::fs::write(config_path(&dir), "{ not json").expect("write");
        let err = set_mirror_enabled(&dir, Some(false)).expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(std::fs::read_to_string(config_path(&dir)).expect("read"), "{ not json");
    }

    #[test]
    fn a_non_object_mirror_section_is_refused_rather_than_replaced() {
        let dir = temp_dir("write-mirror-scalar");
        std::fs::write(config_path(&dir), r#"{"mirror":"on"}"#).expect("write");
        assert!(set_mirror_enabled(&dir, Some(false)).is_err());
    }

    #[test]
    fn bindings_are_read_in_id_order_and_a_broken_one_does_not_hide_the_rest() {
        let dir = temp_dir("bindings");
        std::fs::create_dir_all(dir.join("bindings")).expect("bindings dir");
        let good = |id: &str| {
            format!(
                r#"{{"relayUrl":"http://r","machineId":"m","publicKey":"p","secretKey":"s","workspaceId":"w","bindingId":"{id}"}}"#
            )
        };
        std::fs::write(dir.join("bindings/zzz.json"), good("zzz")).expect("write");
        std::fs::write(dir.join("bindings/aaa.json"), good("aaa")).expect("write");
        std::fs::write(dir.join("bindings/broken.json"), "{}").expect("write");
        let ids: Vec<String> = read_bindings(&dir).into_iter().map(|b| b.binding_id).collect();
        assert_eq!(ids, vec!["aaa".to_string(), "zzz".to_string()]);
    }

    /// `pair.test.ts`: "appends and reads bindings in stable order", including the `0o600` check
    /// it skips on Windows.
    #[test]
    fn an_appended_binding_reads_back_and_is_not_world_readable() {
        let dir = temp_dir("append");
        let binding = |id: &str, relay: &str, machine: &str| Binding {
            binding_id: id.to_string(),
            relay_url: relay.to_string(),
            machine_id: machine.to_string(),
            public_key: format!("pk-{machine}"),
            secret_key: format!("sk-{machine}"),
            workspace_id: format!("w-{machine}"),
        };
        let b1 = binding("bbb", "http://relay-b.test", "m-b");
        let b2 = binding("aaa", "http://relay-a.test", "m-a");
        append_binding(&dir, &b1).expect("b1");
        append_binding(&dir, &b2).expect("b2");

        assert_eq!(read_bindings(&dir), vec![b2.clone(), b1.clone()], "sorted by binding id");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            for id in ["aaa", "bbb"] {
                let mode = std::fs::metadata(binding_path(&dir, id)).expect("stat").permissions().mode();
                assert_eq!(mode & 0o777, 0o600, "{id}");
            }
        }
        // The keys are in `pair.ts`'s insertion order, so the two CLIs write the same bytes.
        let raw = std::fs::read_to_string(binding_path(&dir, "aaa")).expect("read");
        let keys: Vec<&str> = raw
            .lines()
            .filter_map(|line| line.trim().strip_prefix('"'))
            .filter_map(|line| line.split('"').next())
            .collect();
        assert_eq!(keys, vec!["bindingId", "relayUrl", "machineId", "publicKey", "secretKey", "workspaceId"]);
    }

    /// `pair.test.ts`: "runs browser device login and persists user.json" — the persistence half.
    #[test]
    fn a_written_user_config_reads_back_and_creates_the_config_dir() {
        let dir = temp_dir("user-config").join("nested");
        let config = UserConfig {
            relay_url: "http://relay.test".into(),
            user_id: "u1".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            display_name: "Yihao".into(),
        };
        let path = write_user_config(&dir, &config).expect("write");
        assert_eq!(path, user_config_path(&dir));
        assert_eq!(read_user_config(&dir), Some(config));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn a_legacy_relay_json_yields_no_binding() {
        // Documented refusal rather than a guessed id — see `read_bindings`.
        let dir = temp_dir("legacy");
        std::fs::write(dir.join("relay.json"), r#"{"relayUrl":"http://r","machineId":"m","publicKey":"p","secretKey":"s"}"#)
            .expect("write");
        assert!(read_bindings(&dir).is_empty());
    }
}
