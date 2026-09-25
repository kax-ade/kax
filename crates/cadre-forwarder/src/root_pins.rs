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

/// Serialises every [`FileRootPins`] read-decide-write in this process.
///
/// One lock for all of them rather than one per instance, because a daemon can hold two forwarders
/// for one binding across a rebind, each with its own store over the same file. Cross-process races
/// do not arise: one daemon owns a state directory at a time, and it is the only writer.
static FILE_LOCK: Mutex<()> = Mutex::new(());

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
    memory: Mutex<BTreeMap<String, PinnedRoot>>,
    log: fn(&str),
}

impl FileRootPins {
    /// Pins kept in `path`. The parent directory is created on the first write.
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            memory: Mutex::new(BTreeMap::new()),
            log: |line| eprintln!("{line}"),
        }
    }

    /// The file's pins, with anything held only in memory filling the gaps. A missing or corrupt
    /// file reads as empty.
    fn load(&self) -> BTreeMap<String, PinnedRoot> {
        let mut pins: BTreeMap<String, PinnedRoot> = std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        for (user_id, pin) in self.memory.lock().expect("root pin mutex poisoned").iter() {
            pins.entry(user_id.clone()).or_insert_with(|| pin.clone());
        }
        pins
    }

    fn store(&self, pins: &BTreeMap<String, PinnedRoot>) {
        *self.memory.lock().expect("root pin mutex poisoned") = pins.clone();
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

impl RootPinStore for FileRootPins {
    fn get(&self, user_id: &str) -> Option<PinnedRoot> {
        let _serial = FILE_LOCK.lock().expect("root pin file mutex poisoned");
        self.load().get(user_id).cloned()
    }

    fn trust(&self, user_id: &str, root: &str) -> PinnedRoot {
        let _serial = FILE_LOCK.lock().expect("root pin file mutex poisoned");
        let mut pins = self.load();
        if let Some(existing) = pins.get(user_id) {
            return existing.clone();
        }
        let pinned = trust_in(&mut pins, user_id, root);
        self.store(&pins);
        pinned
    }

    fn make_strict(&self, user_id: &str, root: &str) {
        let _serial = FILE_LOCK.lock().expect("root pin file mutex poisoned");
        let mut pins = self.load();
        if make_strict_in(&mut pins, user_id, root) {
            self.store(&pins);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let reopened = FileRootPins::new(&path);
        assert_eq!(
            reopened.get("u-1"),
            Some(PinnedRoot {
                root: "root-a".into(),
                strict: true
            })
        );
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
