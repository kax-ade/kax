//! The account roots this machine has pinned, per user, for one binding (issue #924).
//!
//! # Why the daemon needs these at all
//!
//! Every live scope key this machine mints is sealed to device keys the relay lists: the owner's
//! from `GET /machines/{id}/owner`, a sharee's from a `share` push or `GET /machines/{id}/shares`.
//! A device certificate is what lets the *account* rather than the relay vouch for such a key (see
//! [`crate::device_cert`]), but a certificate is only as good as the root it is checked against,
//! and that root comes from the relay too. Checking against whatever root the relay reports today
//! lets the relay pick both the root and the device it certified.
//!
//! A pin turns "trust the relay every time" into "trust it once": the first root reported for an
//! account is recorded here, and every later answer is checked against the recording. The owner of a
//! binding paired since pinning existed already has a better pin -- the one recorded at enrolment,
//! `Binding::owner_recovery_public_key` -- and that one wins; this store is for sharees, and for the
//! owner of a binding paired before that field existed.
//!
//! # What this does not defend
//!
//! The very first contact. A relay that substitutes a root the first time this machine hears of an
//! account wins the pin, exactly as a client's machine-key pin (#876) is won at first use. Closing
//! that needs the root carried out of band, which pairing does for the owner and nothing yet does
//! for a sharee.
//!
//! # Never replaced from here
//!
//! [`RootPinStore::trust`] is insert-if-absent, full stop. An account whose root genuinely changed
//! -- a recovery reset -- is refused and reported until an operator removes the entry from the
//! file, because from this side a reset root and a substituted one are indistinguishable, and an
//! automatic re-pin would make the pin decorative.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::device_cert::PinnedRoot;

/// Where a forwarder keeps the roots it has pinned. Keyed by sharee user id, and the owner under
/// [`crate::forwarder::OWNER_PIN_KEY`].
pub trait RootPinStore: Send + Sync {
    /// The root pinned for this user, if any.
    fn get(&self, user_id: &str) -> Option<PinnedRoot>;
    /// Pin `root` for this user unless one is already pinned, and answer what is pinned now -- the
    /// entry just written or the one that was already there. Never replaces an existing pin.
    fn trust(&self, user_id: &str, root: &str) -> PinnedRoot;
    /// Mark this user's pin strict, if the pinned root is `root`. Never clears strictness.
    fn make_strict(&self, user_id: &str, root: &str);
}

/// Insert-if-absent, then answer the held value. Shared by both stores so they cannot disagree.
fn trust_in(pins: &mut BTreeMap<String, PinnedRoot>, user_id: &str, root: &str) -> PinnedRoot {
    pins.entry(user_id.to_owned())
        .or_insert_with(|| PinnedRoot {
            root: root.to_owned(),
            strict: false,
        })
        .clone()
}

/// Set `strict` when the held root is `root`, answering whether anything changed.
fn make_strict_in(pins: &mut BTreeMap<String, PinnedRoot>, user_id: &str, root: &str) -> bool {
    match pins.get_mut(user_id) {
        Some(pin) if pin.root == root && !pin.strict => {
            pin.strict = true;
            true
        }
        _ => false,
    }
}

/// Pins held for the life of the process. The default, so an embedder with nowhere to persist still
/// gets pins that hold for as long as it runs.
#[derive(Debug, Default)]
pub struct MemoryRootPins {
    pins: Mutex<BTreeMap<String, PinnedRoot>>,
}

impl MemoryRootPins {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

impl RootPinStore for MemoryRootPins {
    fn get(&self, user_id: &str) -> Option<PinnedRoot> {
        self.pins
            .lock()
            .expect("root pin mutex poisoned")
            .get(user_id)
            .cloned()
    }

    fn trust(&self, user_id: &str, root: &str) -> PinnedRoot {
        trust_in(
            &mut self.pins.lock().expect("root pin mutex poisoned"),
            user_id,
            root,
        )
    }

    fn make_strict(&self, user_id: &str, root: &str) {
        make_strict_in(
            &mut self.pins.lock().expect("root pin mutex poisoned"),
            user_id,
            root,
        );
    }
}

/// Every pin any [`FileRootPins`] in this process has read or written, **per file**, behind the one
/// lock that serialises every read-decide-write.
///
/// Per process rather than per instance, because a daemon can hold two forwarders for one binding
/// across a rebind, each with its own store over the same file -- and what one of them learnt (a
/// pin whose write failed, a strictness it reached) has to hold for the other. Raised in review.
/// Cross-process races do not arise: one daemon owns a state directory at a time, and it is the only
/// writer.
static MEMORY: Mutex<BTreeMap<PathBuf, BTreeMap<String, PinnedRoot>>> = Mutex::new(BTreeMap::new());

/// Pins in one JSON file, `{ userId | "@owner": { root, strict } }`, one file per binding.
///
/// The file is re-read on every call, so two instances over one file agree. Writes go to a
/// temporary file renamed over the original, so a crash cannot leave half a file. A write that
/// fails leaves the pin held in memory for this process and says so -- losing a pin costs a
/// re-pin on the next start, which is where a fresh install begins, and refusing to seal because a
/// disk was full would be an outage over a defence.
#[derive(Debug)]
pub struct FileRootPins {
    path: PathBuf,
    log: fn(&str),
}

impl FileRootPins {
    /// Pins kept in `path`. The parent directory is created on the first write.
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            log: |line| eprintln!("{line}"),
        }
    }

    /// Everything this process has seen, merged with the file, and cached.
    ///
    /// Two rules, both monotonic, and both raised in review:
    ///
    /// - **Memory is never forgotten.** Every pin read or written is kept, so a file that later
    ///   becomes unreadable -- or a write that failed -- cannot make this process trust on first use
    ///   a second time.
    /// - **Strictness only ever rises.** For one root, strict on either side is strict. A failed
    ///   `make_strict` write would otherwise hand the next read the file's older `strict: false`.
    ///
    /// Where the file and memory name *different* roots for one account, memory wins: it is what
    /// this process has been enforcing, and the file changing under it is an edit an operator makes
    /// with the engine stopped (see `docs/known-limitations.md`).
    ///
    /// A file that exists but cannot be parsed is moved aside, loudly, rather than read as empty and
    /// then overwritten -- which would destroy the only record of what was pinned.
    fn load(&self, memory: &mut BTreeMap<String, PinnedRoot>) -> BTreeMap<String, PinnedRoot> {
        let disk: BTreeMap<String, PinnedRoot> = match std::fs::read_to_string(&self.path) {
            Ok(text) => match serde_json::from_str(&text) {
                Ok(pins) => pins,
                Err(err) => {
                    let aside = self.path.with_extension("json.corrupt");
                    let moved = std::fs::rename(&self.path, &aside).is_ok();
                    (self.log)(&format!(
                        "[cadred:relay] the account root pins in {} do not parse ({err}); {} -- \
                         accounts not pinned in this process will be pinned again on first use",
                        self.path.display(),
                        if moved {
                            format!("moved aside to {}", aside.display())
                        } else {
                            "left in place".to_owned()
                        },
                    ));
                    BTreeMap::new()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(err) => {
                (self.log)(&format!(
                    "[cadred:relay] cannot read the account root pins in {} ({err}); using the \
                     pins this process already holds",
                    self.path.display(),
                ));
                BTreeMap::new()
            }
        };
        for (user_id, pin) in disk {
            match memory.get_mut(&user_id) {
                None => {
                    memory.insert(user_id, pin);
                }
                Some(held) if held.root == pin.root => held.strict |= pin.strict,
                Some(_) => {}
            }
        }
        memory.clone()
    }

    fn store(
        &self,
        memory: &mut BTreeMap<String, PinnedRoot>,
        pins: &BTreeMap<String, PinnedRoot>,
    ) {
        // `pins` came from `load`, so it already contains everything memory holds; replacing is a
        // superset, never a loss.
        memory.clone_from(pins);
        let written = (|| -> std::io::Result<()> {
            if let Some(parent) = self.path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let text = serde_json::to_string_pretty(pins).map_err(std::io::Error::other)?;
            let temp = self
                .path
                .with_extension(format!("json.{}.tmp", std::process::id()));
            if let Err(err) =
                std::fs::write(&temp, text).and_then(|()| std::fs::rename(&temp, &self.path))
            {
                let _ = std::fs::remove_file(&temp);
                return Err(err);
            }
            Ok(())
        })();
        if let Err(err) = written {
            (self.log)(&format!(
                "[cadred:relay] could not record an account root pin in {} ({err}); it holds for \
                 this process only",
                self.path.display()
            ));
        }
    }
}

impl FileRootPins {
    /// Run `body` over this file's pins, under the process-wide lock.
    fn with_memory<T>(&self, body: impl FnOnce(&mut BTreeMap<String, PinnedRoot>) -> T) -> T {
        let mut all = MEMORY.lock().expect("root pin memory mutex poisoned");
        body(all.entry(self.path.clone()).or_default())
    }
}

impl RootPinStore for FileRootPins {
    fn get(&self, user_id: &str) -> Option<PinnedRoot> {
        self.with_memory(|memory| self.load(memory).get(user_id).cloned())
    }

    fn trust(&self, user_id: &str, root: &str) -> PinnedRoot {
        self.with_memory(|memory| {
            let mut pins = self.load(memory);
            if let Some(existing) = pins.get(user_id) {
                return existing.clone();
            }
            let pinned = trust_in(&mut pins, user_id, root);
            self.store(memory, &pins);
            pinned
        })
    }

    fn make_strict(&self, user_id: &str, root: &str) {
        self.with_memory(|memory| {
            let mut pins = self.load(memory);
            if make_strict_in(&mut pins, user_id, root) {
                self.store(memory, &pins);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the file itself says, bypassing the process memory every store shares -- the only way
    /// to prove a pin reached disk.
    fn on_disk(path: &std::path::Path, user_id: &str) -> Option<PinnedRoot> {
        let text = std::fs::read_to_string(path).ok()?;
        let pins: BTreeMap<String, PinnedRoot> = serde_json::from_str(&text).ok()?;
        pins.get(user_id).cloned()
    }

    fn temp_path(tag: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!("cadre-root-pins-{tag}-{}", std::process::id()))
            .join("pins.json")
    }

    /// The one property a pin exists for: a second root never replaces the first.
    #[test]
    fn trust_never_replaces_a_pin() {
        for store in [
            Box::new(MemoryRootPins::new()) as Box<dyn RootPinStore>,
            Box::new(FileRootPins::new(temp_path("replace"))),
        ] {
            assert_eq!(store.trust("u-1", "root-a").root, "root-a");
            assert_eq!(store.trust("u-1", "root-b").root, "root-a");
            assert_eq!(
                store.get("u-1").map(|pin| pin.root).as_deref(),
                Some("root-a")
            );
        }
        let _ = std::fs::remove_dir_all(temp_path("replace").parent().expect("parent"));
    }

    /// Strictness is set only for the root that is actually pinned, and a new instance over the
    /// same file sees it -- which is what a restart is.
    #[test]
    fn strictness_is_per_root_and_persists() {
        let path = temp_path("strict");
        let store = FileRootPins::new(&path);
        store.trust("u-1", "root-a");
        store.make_strict("u-1", "root-b");
        assert!(!store.get("u-1").expect("pinned").strict);
        store.make_strict("u-1", "root-a");
        assert_eq!(
            on_disk(&path, "u-1"),
            Some(PinnedRoot {
                root: "root-a".into(),
                strict: true
            })
        );
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    /// A failed strictness write must not let the next read fall back to the file's older,
    /// non-strict entry. The file stays readable; only writing fails.
    #[cfg(unix)]
    #[test]
    fn strictness_survives_a_failed_write() {
        use std::os::unix::fs::PermissionsExt;
        let path = temp_path("strict-write");
        let mut store = FileRootPins::new(&path);
        store.log = |_| {};
        store.trust("u-1", "root-a");
        let dir = path.parent().expect("parent").to_path_buf();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).expect("chmod");
        store.make_strict("u-1", "root-a");
        let strict = store.get("u-1").expect("pinned").strict;
        // A second store over the same file -- a rebind's new forwarder -- agrees.
        let other = FileRootPins::new(&path).get("u-1").expect("pinned").strict;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let written = on_disk(&path, "u-1").expect("on disk").strict;
        let _ = std::fs::remove_dir_all(&dir);
        assert!(other, "another store over the same file sees it too");
        assert!(
            !written,
            "the write really did fail, so the file still says non-strict"
        );
        assert!(
            strict,
            "a strictness this process reached is not lost to a failed write"
        );
    }

    /// A file that stops parsing does not make this process forget what it pinned, and is moved
    /// aside rather than overwritten.
    #[test]
    fn a_corrupt_file_forgets_nothing_already_seen_and_is_kept() {
        let path = temp_path("corrupt");
        let mut store = FileRootPins::new(&path);
        store.log = |_| {};
        store.trust("u-1", "root-a");
        std::fs::write(&path, "{ not json").expect("corrupt");
        assert_eq!(store.trust("u-1", "root-b").root, "root-a");
        assert!(path.with_extension("json.corrupt").exists());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    /// A cold start: pins this process has never seen are read from the file.
    #[test]
    fn a_file_written_before_this_process_is_read() {
        let path = temp_path("cold");
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, r#"{"u-1":{"root":"root-a","strict":true}}"#).expect("seed");
        let store = FileRootPins::new(&path);
        assert_eq!(
            store.get("u-1"),
            Some(PinnedRoot {
                root: "root-a".into(),
                strict: true
            })
        );
        assert_eq!(store.trust("u-1", "root-b").root, "root-a");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    /// A file that cannot be written still pins for this process.
    #[test]
    fn an_unwritable_file_still_pins_in_memory() {
        let blocker = temp_path("unwritable");
        std::fs::create_dir_all(blocker.parent().expect("parent")).expect("mkdir");
        // A directory where the parent of the pin file should be, so every write fails.
        std::fs::write(&blocker, "not a directory").expect("blocker");
        let mut store = FileRootPins::new(blocker.join("pins.json"));
        store.log = |_| {};
        assert_eq!(store.trust("u-1", "root-a").root, "root-a");
        assert_eq!(store.trust("u-1", "root-b").root, "root-a");
        let _ = std::fs::remove_dir_all(blocker.parent().expect("parent"));
    }
}
