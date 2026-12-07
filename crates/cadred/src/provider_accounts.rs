//! Vendor-native login custody. No vendor credential is opened or copied here.
//!
//! Each account gets a private vendor home. Session/native-id pins are immutable; selection only
//! affects new chats. Retired homes stay available to their sessions. Login is allowed only before
//! first use, with a durable reservation published under the pinning lock, so it cannot change a
//! live identity. Interactive login never holds the global metadata lock.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use cadre_protocol::binding::vendor_wire_name;
use cadre_protocol::generated::{ProviderQuota, Vendor};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const SCHEMA: u32 = 1;
const MAX_INDEX_BYTES: u64 = 128 * 1024;
const MAX_PIN_BYTES: u64 = 16 * 1024;
const MAX_PROFILES: usize = 32;
const MAX_QUOTA_BYTES: u64 = 32 * 1024;
// Accept up to a leap year; structured native windows must have a meaningful bounded duration.
const MAX_QUOTA_WINDOW_MINUTES: f64 = 366.0 * 24.0 * 60.0;

#[derive(Clone, Debug)]
pub struct ProviderAccounts {
    state_dir: PathBuf,
}

/// Trusted daemon identity used to inherit an existing session's account pin.
#[derive(Clone, Copy, Debug)]
pub enum AccountSource<'a> {
    Native(&'a str),
    Cadre(&'a str),
}

/// Display metadata only. The vendor's credentials never enter this record.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NativeAccount {
    pub id: String,
    pub vendor: Vendor,
    pub name: String,
    pub retired: bool,
    /// Manual login is refused after first use; native token refresh remains vendor-owned.
    pub sealed: bool,
    /// Non-secret login generation, used to invalidate local probe verdicts.
    pub login_revision: String,
    /// Durable reservation: an orphaned vendor login must never overlap first use.
    pub login_pending: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NativeAccounts {
    schema: u32,
    pub revision: String,
    pub accounts: Vec<NativeAccount>,
    pub selected: BTreeMap<String, String>,
}

impl Default for NativeAccounts {
    fn default() -> Self {
        Self {
            schema: SCHEMA,
            revision: "empty".into(),
            accounts: Vec::new(),
            selected: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "camelCase")]
enum AccountRef {
    Ambient { home: PathBuf },
    Managed { id: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Pin {
    schema: u32,
    vendor: Vendor,
    identity: String,
    account: AccountRef,
}

/// An immutable launch decision, passed inside the daemon rather than in binding arguments.
#[derive(Clone, Debug)]
pub struct AccountLaunch {
    pub home: PathBuf,
    pub managed: bool,
    /// Unclaimed legacy state cannot hold custody metadata. Only ambient launches may omit it.
    persistent: bool,
    vendor: Vendor,
    account: AccountRef,
}

// Explicitly unlock before closing. On Unix a concurrent process spawn can briefly inherit the
// descriptor between fork and exec; close alone leaves its shared open-file lock held until exec.
struct AccountLock(File);

impl Drop for AccountLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

impl ProviderAccounts {
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            state_dir: state_dir.into(),
        }
    }

    pub(crate) async fn blocking<T: Send + 'static>(
        &self,
        transaction: impl FnOnce(Self) -> io::Result<T> + Send + 'static,
    ) -> io::Result<T> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || transaction(store))
            .await
            .map_err(io::Error::other)?
    }

    fn root(&self) -> PathBuf {
        self.state_dir.join("provider-accounts")
    }

    fn lock(&self) -> io::Result<AccountLock> {
        // Establish a missing directory before applying the repository's ownership check.
        // ensure_state_dir leaves an existing foreign directory unchanged.
        crate::paths::ensure_state_dir(&self.state_dir)?;
        // Do not let a mistyped state path turn account custody into vendor-home mutation.
        if let Some(reason) =
            crate::harden::refused(&self.state_dir, &cadre_daemon_support::home::home_dir())
        {
            return Err(invalid(reason));
        }
        private_dir(&self.root())?;
        let path = self.root().join(".lock");
        reject_link(&path)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let file = options.open(&path)?;
        private_file(&file)?;
        // Transactions contain only bounded metadata I/O. Ordinary contention is not a custody
        // conflict and must not terminate a session registering a corrected native identity.
        file.lock()?;
        Ok(AccountLock(file))
    }

    fn read(&self) -> io::Result<NativeAccounts> {
        let index: NativeAccounts =
            read_json(&self.root().join("index.json"), MAX_INDEX_BYTES)?.unwrap_or_default();
        if index.schema != SCHEMA
            || index.accounts.len() > MAX_PROFILES * 2
            || index.revision.len() > 64
        {
            return Err(invalid("unsupported or oversized provider account index"));
        }
        let mut ids = std::collections::BTreeSet::new();
        for account in &index.accounts {
            supported(account.vendor)?;
            valid_id(&account.id)?;
            valid_id(&account.login_revision)?;
            valid_name(&account.name)?;
            if !ids.insert(&account.id)
                || index
                    .accounts
                    .iter()
                    .filter(|a| a.vendor == account.vendor)
                    .count()
                    > MAX_PROFILES
            {
                return Err(invalid("duplicate or excessive provider accounts"));
            }
        }
        for (vendor, id) in &index.selected {
            if !index
                .accounts
                .iter()
                .any(|a| vendor_wire_name(a.vendor) == vendor && a.id == *id && !a.retired)
            {
                return Err(invalid("selected provider account does not exist"));
            }
        }
        Ok(index)
    }

    fn save(&self, index: &mut NativeAccounts) -> io::Result<()> {
        index.revision = uuid::Uuid::new_v4().to_string();
        publish(&self.root().join("index.json"), index)
    }

    pub fn list(&self) -> io::Result<NativeAccounts> {
        let _lock = self.lock()?;
        self.read()
    }

    fn quota_path(&self, vendor: Vendor, id: &str) -> io::Result<PathBuf> {
        supported(vendor)?;
        valid_id(id)?;
        reject_link(&self.root().join("quota"))?;
        reject_link(&self.root().join("quota").join(vendor_wire_name(vendor)))?;
        Ok(self
            .root()
            .join("quota")
            .join(vendor_wire_name(vendor))
            .join(format!("{id}.json")))
    }

    /// Last native measurement; reading it never starts a vendor or opens a credential file.
    pub fn quota(&self, vendor: Vendor, id: &str) -> io::Result<Option<ProviderQuota>> {
        let _lock = self.lock()?;
        // Cached metadata stays readable when login was interrupted, so the owner can see and
        // retire that account. Reading a measurement never needs permission to launch its home.
        if !self
            .read()?
            .accounts
            .iter()
            .any(|account| account.vendor == vendor && account.id == id)
        {
            return Err(invalid("native account not found"));
        }
        let quota = read_json(&self.quota_path(vendor, id)?, MAX_QUOTA_BYTES)?;
        if let Some(quota) = &quota {
            valid_quota(quota)?;
        }
        Ok(quota)
    }

    pub fn pinned_account(&self, vendor: Vendor, session_id: &str) -> io::Result<Option<String>> {
        if !self.root().try_exists()? {
            return Ok(None);
        }
        let _lock = self.lock()?;
        match self
            .read_pin("cadre", vendor, session_id)?
            .map(|pin| pin.account)
        {
            Some(AccountRef::Managed { id }) => {
                self.managed_home(&self.read()?, vendor, &id)?;
                Ok(Some(id))
            }
            _ => Ok(None),
        }
    }

    /// The account is the immutable launch decision, never whichever default is selected now.
    pub(crate) fn record_quota(
        &self,
        launch: &AccountLaunch,
        quota: &ProviderQuota,
    ) -> io::Result<()> {
        let AccountRef::Managed { id } = &launch.account else {
            return Ok(());
        };
        valid_quota(quota)?;
        let _lock = self.lock()?;
        self.managed_home(&self.read()?, launch.vendor, id)?;
        let path = self.quota_path(launch.vendor, id)?;
        if let Some(previous) = read_json::<ProviderQuota>(&path, MAX_QUOTA_BYTES)? {
            valid_quota(&previous)?;
            if quota_time(&previous.measured_at)? > quota_time(&quota.measured_at)? {
                return Ok(());
            }
        }
        private_dir(&self.root().join("quota"))?;
        private_dir(
            path.parent()
                .ok_or_else(|| invalid("quota parent missing"))?,
        )?;
        publish(&path, quota)
    }

    pub fn create(&self, vendor: Vendor, name: &str) -> io::Result<NativeAccount> {
        supported(vendor)?;
        valid_name(name)?;
        let _lock = self.lock()?;
        let mut index = self.read()?;
        if index.accounts.iter().filter(|a| a.vendor == vendor).count() >= MAX_PROFILES {
            return Err(invalid("at most 32 native accounts per provider"));
        }
        let account = NativeAccount {
            id: uuid::Uuid::new_v4().to_string(),
            login_revision: uuid::Uuid::new_v4().to_string(),
            login_pending: false,
            vendor,
            name: name.to_owned(),
            retired: false,
            sealed: false,
        };
        private_dir(&self.root().join(vendor_wire_name(vendor)))?;
        private_dir(&self.home(vendor, &account.id)?)?;
        index.accounts.push(account.clone());
        self.save(&mut index)?;
        Ok(account)
    }

    /// `None` selects the ambient vendor CLI for future new chats.
    pub fn select(&self, vendor: Vendor, id: Option<&str>) -> io::Result<()> {
        supported(vendor)?;
        let _lock = self.lock()?;
        let mut index = self.read()?;
        let key = vendor_wire_name(vendor).to_owned();
        if let Some(id) = id {
            if !index
                .accounts
                .iter()
                .any(|a| a.vendor == vendor && a.id == id && !a.retired && !a.login_pending)
            {
                return Err(invalid(
                    "native account is missing, retired, or belongs to another provider",
                ));
            }
            self.managed_home(&index, vendor, id)?;
            index.selected.insert(key, id.to_owned());
        } else {
            index.selected.remove(&key);
        }
        self.save(&mut index)
    }

    pub fn retire(&self, vendor: Vendor, id: &str) -> io::Result<()> {
        let _lock = self.lock()?;
        let mut index = self.read()?;
        let account = index
            .accounts
            .iter_mut()
            .find(|a| a.vendor == vendor && a.id == id)
            .ok_or_else(|| invalid("native account not found"))?;
        account.retired = true;
        if index
            .selected
            .get(vendor_wire_name(vendor))
            .is_some_and(|selected| selected == id)
        {
            index.selected.remove(vendor_wire_name(vendor));
        }
        self.save(&mut index)
    }

    /// Reserve this account across interactive login. Never call after first use.
    pub fn login<T>(
        &self,
        vendor: Vendor,
        id: &str,
        run: impl FnOnce(&Path) -> io::Result<T>,
    ) -> io::Result<T> {
        let _lock = self.lock()?;
        let mut index = self.read()?;
        let account = index
            .accounts
            .iter()
            .find(|a| a.vendor == vendor && a.id == id && !a.retired)
            .ok_or_else(|| invalid("native account not found or retired"))?;
        if account.login_pending {
            return Err(invalid(
                "a previous login was interrupted; retire this account and create another",
            ));
        }
        if account.sealed {
            return Err(invalid("this account is pinned to sessions; create a new account to log in as another identity"));
        }
        let home = self.managed_home(&index, vendor, id)?;
        index
            .accounts
            .iter_mut()
            .find(|a| a.id == id)
            .expect("validated account")
            .login_pending = true;
        self.save(&mut index)?;
        drop(_lock);
        // A killed parent or panic leaves the durable reservation in place even if the vendor
        // process survives. Only an orderly return may clear it; no PID-reuse guessing/recovery.
        let result = run(&home);
        let _lock = self.lock()?;
        let mut index = self.read()?;
        let account = index
            .accounts
            .iter_mut()
            .find(|a| a.vendor == vendor && a.id == id && a.login_pending)
            .ok_or_else(|| invalid("native account login reservation is missing"))?;
        account.login_pending = false;
        account.login_revision = uuid::Uuid::new_v4().to_string();
        self.save(&mut index)?;
        result
    }

    /// Resolve and persist the account before launching the vendor. Unknown legacy native sources
    /// remain ambient. `use_selected` is false for endpoint-profile/settings-file auth modes.
    pub fn prepare(
        &self,
        vendor: Vendor,
        session_id: &str,
        native_source: Option<&str>,
        ambient_home: &Path,
        use_selected: bool,
        allow_managed: bool,
    ) -> io::Result<AccountLaunch> {
        self.prepare_with_source(
            vendor,
            session_id,
            native_source.map(AccountSource::Native),
            ambient_home,
            use_selected,
            allow_managed,
        )
    }

    pub fn prepare_with_source(
        &self,
        vendor: Vendor,
        session_id: &str,
        source: Option<AccountSource<'_>>,
        ambient_home: &Path,
        use_selected: bool,
        allow_managed: bool,
    ) -> io::Result<AccountLaunch> {
        supported(vendor)?;
        self.validate_ambient_home(ambient_home)?;
        valid_identity(session_id)?;
        if !ambient_home.is_absolute() {
            return Err(invalid("vendor home must be absolute"));
        }
        reject_link(&self.root())?;
        if !self.root().try_exists()?
            && self.state_dir.try_exists()?
            && crate::harden::refused(&self.state_dir, &cadre_daemon_support::home::home_dir())
                .is_some()
        {
            // Hardening is advisory for existing ambient sessions. Do not claim a foreign state
            // directory merely because a session starts there. There is no account store to select
            // or resume from; account management itself still refuses this directory in lock().
            return Ok(AccountLaunch {
                home: ambient_home.to_owned(),
                managed: false,
                persistent: false,
                vendor,
                account: AccountRef::Ambient {
                    home: ambient_home.to_owned(),
                },
            });
        }
        let _lock = self.lock()?;
        let mut index = self.read()?;
        let existing = self.read_pin("cadre", vendor, session_id)?;
        let has_source = source.is_some();
        let source = source
            .map(|source| match source {
                AccountSource::Native(id) => self.read_pin("native", vendor, id),
                AccountSource::Cadre(id) => self.read_pin("cadre", vendor, id),
            })
            .transpose()?
            .flatten();
        if let (Some(existing), Some(source)) = (&existing, &source) {
            if existing.account != source.account {
                return Err(invalid(
                    "session and native source belong to different provider accounts",
                ));
            }
        }
        let account = existing.or(source).map(|p| p.account).unwrap_or_else(|| {
            if !has_source && use_selected {
                if let Some(id) = index.selected.get(vendor_wire_name(vendor)) {
                    return AccountRef::Managed { id: id.clone() };
                }
            }
            AccountRef::Ambient {
                home: ambient_home.to_owned(),
            }
        });
        if matches!(account, AccountRef::Managed { .. }) && !allow_managed {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "managed native accounts require owner authorization and cannot use binding auth, endpoint, home, or CLI argument overrides",
            ));
        }
        let home = match &account {
            AccountRef::Ambient { home } => home.clone(),
            AccountRef::Managed { id } => {
                let home = self.managed_home(&index, vendor, id)?;
                let entry = index
                    .accounts
                    .iter_mut()
                    .find(|a| a.id == *id)
                    .ok_or_else(|| invalid("pinned native account was removed"))?;
                if !entry.sealed {
                    entry.sealed = true;
                    self.save(&mut index)?;
                }
                home
            }
        };
        self.write_pin("cadre", vendor, session_id, &account)?;
        Ok(AccountLaunch {
            home,
            managed: matches!(account, AccountRef::Managed { .. }),
            persistent: true,
            vendor,
            account,
        })
    }

    pub fn bind_native(&self, launch: &AccountLaunch, native_id: &str) -> io::Result<()> {
        if !launch.persistent {
            return Ok(());
        }
        let _lock = self.lock()?;
        self.write_pin("native", launch.vendor, native_id, &launch.account)
    }

    /// Transcript roots fail closed on invalid pins; callers must not search an ambient fallback.
    pub fn transcript_home(
        &self,
        vendor: Vendor,
        session_id: Option<&str>,
        native_id: Option<&str>,
    ) -> io::Result<Option<PathBuf>> {
        supported(vendor)?;
        // Existing installations do not acquire account state just to search ordinary history.
        if !self.root().try_exists()? {
            return Ok(None);
        }
        let _lock = self.lock()?;
        let index = self.read()?;
        let session = session_id
            .map(|id| self.read_pin("cadre", vendor, id))
            .transpose()?
            .flatten();
        let native = native_id
            .map(|id| self.read_pin("native", vendor, id))
            .transpose()?
            .flatten();
        if let (Some(a), Some(b)) = (&session, &native) {
            if a.account != b.account {
                return Err(invalid("conflicting transcript account pins"));
            }
        }
        session
            .or(native)
            .map(|pin| match pin.account {
                AccountRef::Ambient { home } => Ok(home),
                AccountRef::Managed { id } => self.managed_home(&index, vendor, &id),
            })
            .transpose()
    }

    /// A caller cannot route a protected account through the unprivileged ambient-home path.
    /// Check existing symlinks and the nearest existing ancestor of missing vendor homes.
    pub fn validate_ambient_home(&self, home: &Path) -> io::Result<()> {
        if !home.is_absolute() {
            return Err(invalid("vendor home must be absolute"));
        }
        let resolved = resolve_missing(home)?;
        // The reserved account-tree name applies to every state directory, including a different
        // daemon's store. Canonicalization also catches aliases into those private trees.
        if resolved.starts_with(resolve_missing(&self.root())?)
            || resolved.components().any(|component| {
                component
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case("provider-accounts")
            })
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "a protected provider account home cannot be used as an ambient override",
            ));
        }
        Ok(())
    }

    fn home(&self, vendor: Vendor, id: &str) -> io::Result<PathBuf> {
        supported(vendor)?;
        valid_id(id)?;
        Ok(self.root().join(vendor_wire_name(vendor)).join(id))
    }

    fn managed_home(
        &self,
        index: &NativeAccounts,
        vendor: Vendor,
        id: &str,
    ) -> io::Result<PathBuf> {
        let account = index
            .accounts
            .iter()
            .find(|a| a.vendor == vendor && a.id == id)
            .ok_or_else(|| invalid("pinned native account is missing"))?;
        if account.login_pending {
            return Err(invalid(
                "a previous login was interrupted; retire this account and create another",
            ));
        }
        let parent = self.root().join(vendor_wire_name(vendor));
        reject_link(&parent)?;
        let home = self.home(vendor, id)?;
        reject_link(&home)?;
        if !home.is_dir() {
            return Err(invalid("native account home is missing"));
        }
        private_dir(&home)?;
        std::fs::canonicalize(home)
    }

    fn pin_path(&self, kind: &str, vendor: Vendor, id: &str) -> io::Result<PathBuf> {
        supported(vendor)?;
        valid_identity(id)?;
        let digest: String = Sha256::digest(format!("{}\0{id}", vendor_wire_name(vendor)))
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(self
            .root()
            .join("pins")
            .join(format!("{kind}-{digest}.json")))
    }

    fn read_pin(&self, kind: &str, vendor: Vendor, id: &str) -> io::Result<Option<Pin>> {
        reject_link(&self.root().join("pins"))?;
        let pin: Option<Pin> = read_json(&self.pin_path(kind, vendor, id)?, MAX_PIN_BYTES)?;
        if let Some(pin) = &pin {
            if pin.schema != SCHEMA || pin.vendor != vendor || pin.identity != id {
                return Err(invalid("invalid provider account pin"));
            }
            match &pin.account {
                AccountRef::Managed { id } => valid_id(id)?,
                AccountRef::Ambient { home } if home.is_absolute() => {
                    self.validate_ambient_home(home)?
                }
                AccountRef::Ambient { .. } => return Err(invalid("invalid ambient account home")),
            }
        }
        Ok(pin)
    }

    fn write_pin(
        &self,
        kind: &str,
        vendor: Vendor,
        id: &str,
        account: &AccountRef,
    ) -> io::Result<()> {
        if let Some(previous) = self.read_pin(kind, vendor, id)? {
            return if previous.account == *account {
                Ok(())
            } else {
                Err(invalid("provider account pin cannot change"))
            };
        }
        private_dir(&self.root().join("pins"))?;
        publish(
            &self.pin_path(kind, vendor, id)?,
            &Pin {
                schema: SCHEMA,
                vendor,
                identity: id.to_owned(),
                account: account.clone(),
            },
        )
    }
}

fn supported(vendor: Vendor) -> io::Result<()> {
    if matches!(vendor, Vendor::Claude | Vendor::Codex) {
        Ok(())
    } else {
        Err(invalid("native accounts support Claude and Codex only"))
    }
}

fn valid_id(id: &str) -> io::Result<()> {
    if uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id) {
        Ok(())
    } else {
        Err(invalid("invalid native account id"))
    }
}

fn valid_name(name: &str) -> io::Result<()> {
    if name.trim() != name
        || name.is_empty()
        || name.chars().count() > 64
        || name.chars().any(char::is_control)
    {
        Err(invalid(
            "account names need 1–64 characters without control characters",
        ))
    } else {
        Ok(())
    }
}

fn quota_time(value: &str) -> io::Result<(i64, u32)> {
    cadre_daemon_support::timestamps::parse_rfc3339(value)
        .ok_or_else(|| invalid("invalid provider quota timestamp"))
}

fn valid_quota(quota: &ProviderQuota) -> io::Result<()> {
    quota_time(&quota.measured_at)?;
    if quota.windows.len() > 16 {
        return Err(invalid("too many provider quota windows"));
    }
    for window in &quota.windows {
        if window.id.is_empty()
            || window.id.len() > 128
            || window.id.chars().any(char::is_control)
            || window
                .label
                .as_ref()
                .is_some_and(|label| label.len() > 256 || label.chars().any(char::is_control))
            || window
                .used_percent
                .is_some_and(|percent| !percent.is_finite() || !(0.0..=100.0).contains(&percent))
            || window.minutes.is_some_and(|minutes| {
                !minutes.is_finite()
                    || !(0.0..=MAX_QUOTA_WINDOW_MINUTES).contains(&minutes)
                    || minutes == 0.0
            })
        {
            return Err(invalid("invalid provider quota window"));
        }
        if let Some(reset) = &window.resets_at {
            quota_time(reset)?;
        }
    }
    if serde_json::to_vec(quota)?.len() > MAX_QUOTA_BYTES as usize {
        return Err(invalid("provider quota measurement is too large"));
    }
    Ok(())
}

fn valid_identity(id: &str) -> io::Result<()> {
    if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) {
        Err(invalid("invalid session identity"))
    } else {
        Ok(())
    }
}

fn resolve_missing(path: &Path) -> io::Result<PathBuf> {
    let mut ancestor = path;
    let mut suffix = Vec::new();
    loop {
        match std::fs::canonicalize(ancestor) {
            Ok(mut resolved) => {
                for part in suffix.into_iter().rev() {
                    if part == std::ffi::OsStr::new("..") {
                        resolved.pop();
                    } else if part != std::ffi::OsStr::new(".") {
                        resolved.push(part);
                    }
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let component = ancestor
                    .components()
                    .next_back()
                    .ok_or_else(|| invalid("vendor home has no existing ancestor"))?;
                suffix.push(component.as_os_str().to_owned());
                ancestor = ancestor
                    .parent()
                    .ok_or_else(|| invalid("vendor home has no existing ancestor"))?;
            }
            Err(error) => return Err(error),
        }
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn reject_link(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(invalid("provider account paths must not be symbolic links"))
        }
        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn private_dir(path: &Path) -> io::Result<()> {
    reject_link(path)?;
    let builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    let mut builder = builder;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    match builder.create(path) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err),
    }
    if !path.is_dir() {
        return Err(invalid("provider account path is not a directory"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)]
    cadre_daemon_support::owner_only::apply_owner_only_acl(path).map_err(io::Error::other)?;
    Ok(())
}

fn private_file(file: &File) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = file;
    Ok(())
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path, limit: u64) -> io::Result<Option<T>> {
    reject_link(path)?;
    let file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if !file.metadata()?.is_file() {
        return Err(invalid("provider account metadata is not a file"));
    }
    private_file(&file)?;
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(invalid("provider account metadata is too large"));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid("provider account metadata is corrupt"))
}

fn publish(path: &Path, value: &impl Serialize) -> io::Result<()> {
    reject_link(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| invalid("metadata parent missing"))?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    private_file(temp.as_file())?;
    serde_json::to_writer(&mut temp, value)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|err| err.error)?;
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, ProviderAccounts, PathBuf) {
        let dir = tempfile::tempdir().expect("scratch");
        let store = ProviderAccounts::new(dir.path().join("cadre"));
        let ambient = dir.path().join("ambient");
        std::fs::create_dir(&ambient).expect("ambient");
        (dir, store, ambient)
    }

    #[test]
    fn sandboxed_managed_launches_seal_pin_and_scope_policy_to_one_account() {
        const PROBE: &str = "CADRE_TEST_SANDBOX_NATIVE_ACCOUNT_PROBE";
        if std::env::var_os(PROBE).is_none() {
            let mut command = cadre_process::command(std::env::current_exe().unwrap());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt as _;
                command.creation_flags(0x0800_0000);
            }
            let result = command
                .args([
                    "--exact",
                    "provider_accounts::tests::sandboxed_managed_launches_seal_pin_and_scope_policy_to_one_account",
                    "--nocapture",
                ])
                .env(PROBE, "1")
                .env(cadre_process::sandbox::MODE_ENV, "on")
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}{}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            return;
        }
        let (dir, store, ambient) = fixture();
        std::env::set_var("CADRE_CONFIG_DIR", dir.path().join("cadre"));
        for vendor in [Vendor::Claude, Vendor::Codex] {
            let account = store.create(vendor, "Synthetic account").unwrap();
            let sibling = store.create(vendor, "Sibling account").unwrap();
            let sibling_home = store.home(vendor, &sibling.id).unwrap();
            store.select(vendor, Some(&account.id)).unwrap();
            // Unauthorized sandboxed launches still refuse before sealing or pinning.
            let denied = store
                .prepare(vendor, "untrusted-chat", None, &ambient, true, false)
                .expect_err("unauthorized managed launches must still refuse");
            assert_eq!(denied.kind(), io::ErrorKind::PermissionDenied);
            assert!(!store
                .list()
                .unwrap()
                .accounts
                .iter()
                .any(|a| a.id == account.id && a.sealed));

            // Authorized sandboxed launches seal, pin, and grant only that single managed home.
            let launch = store
                .prepare(vendor, "sandboxed-chat", None, &ambient, true, true)
                .expect("sandboxed managed account launch should succeed");
            assert!(launch.managed);
            assert!(store
                .list()
                .unwrap()
                .accounts
                .iter()
                .any(|a| a.id == account.id && a.sealed));

            let env_name = match vendor {
                Vendor::Claude => "CLAUDE_CONFIG_DIR",
                Vendor::Codex => "CODEX_HOME",
                Vendor::Gemini => unreachable!(),
            };
            let mut policy = cadre_process::sandbox::Policy::for_cwd(None);
            let home_str = launch.home.to_string_lossy().into_owned();
            assert!(policy.allow_managed_homes_from_env([(env_name, home_str.as_str())]));
            let canonical_home = std::fs::canonicalize(&launch.home).unwrap();
            let canonical_sibling = std::fs::canonicalize(&sibling_home).unwrap();
            let strip_unc = |p: std::path::PathBuf| {
                let s = p.to_string_lossy().into_owned();
                std::path::PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
            };
            let canonical_home = strip_unc(canonical_home);
            let canonical_sibling = strip_unc(canonical_sibling);
            assert!(policy.allow_read.iter().any(|p| p == &canonical_home));
            assert!(policy.allow_write.iter().any(|p| p == &canonical_home));
            assert!(!policy.allow_read.iter().any(|p| p == &canonical_sibling));
            assert!(!policy.allow_write.iter().any(|p| p == &canonical_sibling));
            assert!(policy
                .deny_read
                .iter()
                .any(|p| canonical_home.starts_with(p)));

            // Resuming and forking an existing managed pin continue using the managed account.
            store.bind_native(&launch, "native-source").unwrap();
            store.select(vendor, None).unwrap();
            for (session, native) in [
                ("sandboxed-chat", None),
                ("fork-chat", Some("native-source")),
            ] {
                let resumed = store
                    .prepare(vendor, session, native, &ambient, true, true)
                    .expect("pinned managed session should remain available under sandbox");
                assert_eq!(resumed.home, launch.home);
                assert!(resumed.managed);
            }
            assert!(
                !store
                    .prepare(vendor, "ambient-chat", None, &ambient, true, true)
                    .unwrap()
                    .managed
            );
        }
    }

    #[test]
    fn quotas_stay_with_the_immutable_launch_account_and_reject_bad_or_old_readings() {
        let (_dir, store, ambient) = fixture();
        let a = store.create(Vendor::Codex, "Work").unwrap();
        let b = store.create(Vendor::Codex, "Personal").unwrap();
        assert!(store.quota(Vendor::Codex, &a.id).unwrap().is_none());
        store.select(Vendor::Codex, Some(&a.id)).unwrap();
        let launch = store
            .prepare(Vendor::Codex, "chat-a", None, &ambient, true, true)
            .unwrap();
        store.select(Vendor::Codex, Some(&b.id)).unwrap();
        let measurement: ProviderQuota = serde_json::from_value(serde_json::json!({
            "measuredAt": "2026-11-06T00:05:00.000000002Z", "available": true,
            "windows": [{"id": "weekly", "usedPercent": 100, "resetsAt": "2026-11-09T00:00:00Z"}]
        }))
        .unwrap();
        store.record_quota(&launch, &measurement).unwrap();
        assert_eq!(
            store.quota(Vendor::Codex, &a.id).unwrap().unwrap(),
            measurement
        );
        assert!(store.quota(Vendor::Codex, &b.id).unwrap().is_none());
        assert_eq!(
            store
                .pinned_account(Vendor::Codex, "chat-a")
                .unwrap()
                .as_deref(),
            Some(a.id.as_str())
        );
        let mut older = measurement.clone();
        older.measured_at = "2026-11-06T01:05:00.000000001+01:00".into();
        older.available = false;
        older.windows.clear();
        store.record_quota(&launch, &older).unwrap();
        assert_eq!(
            store.quota(Vendor::Codex, &a.id).unwrap().unwrap(),
            measurement
        );
        for malformed in [
            {
                let mut q = measurement.clone();
                q.measured_at = "yesterday".into();
                q
            },
            {
                let mut q = measurement.clone();
                q.windows[0].used_percent = Some(101.0);
                q
            },
            {
                let mut q = measurement.clone();
                q.windows[0].minutes = Some(1e308);
                q
            },
            {
                let mut q = measurement.clone();
                q.windows[0].resets_at = Some("soon".into());
                q
            },
            {
                let mut q = measurement.clone();
                q.windows = vec![q.windows[0].clone(); 17];
                q
            },
        ] {
            assert!(store.record_quota(&launch, &malformed).is_err());
        }
        assert_eq!(
            store.quota(Vendor::Codex, &a.id).unwrap().unwrap(),
            measurement
        );
        store.retire(Vendor::Codex, &a.id).unwrap();
        assert_eq!(
            store.quota(Vendor::Codex, &a.id).unwrap().unwrap(),
            measurement
        );
    }

    #[test]
    fn unclaimed_state_allows_ambient_sessions_but_never_account_management() {
        let (dir, store, ambient) = fixture();
        std::fs::create_dir(&store.state_dir).unwrap();
        let foreign = store.state_dir.join("unrelated-file");
        std::fs::write(&foreign, "leave unchanged").unwrap();
        for vendor in [Vendor::Claude, Vendor::Codex] {
            let launch = store
                .prepare(vendor, "chat", Some("legacy-native"), &ambient, true, true)
                .expect("ambient compatibility");
            assert!(!launch.managed && !launch.persistent);
            assert_eq!(launch.home, ambient);
            store.bind_native(&launch, "native").unwrap();
            assert!(store.create(vendor, "Account").is_err());
            assert!(store.select(vendor, None).is_err());
        }
        assert!(!store.root().exists());
        assert_eq!(std::fs::read_to_string(foreign).unwrap(), "leave unchanged");
        assert!(store
            .prepare(
                Vendor::Codex,
                "bad-home",
                None,
                &dir.path().join("cadre/provider-accounts/codex/missing"),
                true,
                true,
            )
            .is_err());
        std::fs::create_dir(store.root()).unwrap();
        assert!(store
            .prepare(Vendor::Codex, "fail-closed", None, &ambient, true, true)
            .is_err());
    }

    #[test]
    fn selection_changes_new_chats_but_never_resume_fork_or_restart() {
        let (dir, store, ambient) = fixture();
        for vendor in [Vendor::Claude, Vendor::Codex] {
            let a = store.create(vendor, "Work").expect("A");
            let b = store.create(vendor, "Personal").expect("B");
            store.select(vendor, Some(&a.id)).expect("select A");
            let first = store
                .prepare(vendor, "first", None, &ambient, true, true)
                .expect("first");
            assert!(first.managed);
            store
                .bind_native(&first, "native-first")
                .expect("native pin");
            store.select(vendor, Some(&b.id)).expect("select B");
            let restarted = ProviderAccounts::new(dir.path().join("cadre"));
            let resumed = restarted
                .prepare(vendor, "first", Some("native-first"), &ambient, true, true)
                .expect("resume");
            let forked = restarted
                .prepare(vendor, "fork", Some("native-first"), &ambient, false, true)
                .expect("fork despite changed auth mode");
            let new = restarted
                .prepare(vendor, "new", None, &ambient, true, true)
                .expect("new chat");
            assert_eq!(resumed.home, first.home);
            assert_eq!(forked.home, first.home);
            assert_ne!(new.home, first.home);
            assert!(new.home.ends_with(&b.id));
            assert_eq!(
                restarted
                    .transcript_home(vendor, None, Some("native-first"))
                    .expect("root"),
                Some(first.home)
            );
        }
    }

    #[test]
    fn legacy_resumes_and_explicit_api_routes_keep_the_ambient_home() {
        let (_dir, store, ambient) = fixture();
        let before = store
            .prepare(
                Vendor::Claude,
                "before-selection",
                None,
                &ambient,
                true,
                true,
            )
            .expect("ambient");
        assert!(!before.managed);
        let account = store.create(Vendor::Claude, "Work").expect("account");
        store
            .select(Vendor::Claude, Some(&account.id))
            .expect("select");
        for (sid, native, cli) in [
            ("before-selection", None, true),
            ("legacy", Some("unknown-native"), true),
            ("api", None, false),
        ] {
            let launch = store
                .prepare(Vendor::Claude, sid, native, &ambient, cli, true)
                .expect("ambient route");
            assert!(!launch.managed);
            assert_eq!(launch.home, ambient);
        }
        assert!(!store.list().expect("list").accounts[0].sealed);
    }

    #[test]
    fn retirement_keeps_pins_and_custody_but_refuses_new_selection_and_login() {
        let (_dir, store, ambient) = fixture();
        let account = store.create(Vendor::Codex, "Work").expect("account");
        store
            .select(Vendor::Codex, Some(&account.id))
            .expect("select");
        store
            .login(Vendor::Codex, &account.id, |home| {
                std::fs::write(home.join("vendor-owned-auth"), "synthetic fixture")
            })
            .expect("unused login");
        let launch = store
            .prepare(Vendor::Codex, "chat", None, &ambient, true, true)
            .expect("pin");
        assert!(store
            .login::<()>(Vendor::Codex, &account.id, |_| panic!(
                "sealed login must not run"
            ))
            .is_err());
        store.bind_native(&launch, "native").expect("native");
        store.retire(Vendor::Codex, &account.id).expect("retire");
        assert!(store.list().expect("list").selected.is_empty());
        assert!(store.select(Vendor::Codex, Some(&account.id)).is_err());
        assert!(launch.home.join("vendor-owned-auth").is_file());
        assert_eq!(
            store
                .prepare(Vendor::Codex, "chat", Some("native"), &ambient, true, true)
                .expect("resume retired")
                .home,
            launch.home
        );
        assert!(
            !store
                .prepare(Vendor::Codex, "new", None, &ambient, true, true)
                .expect("new ambient")
                .managed
        );
    }

    #[test]
    fn pins_refuse_conflicting_aliases_and_cross_vendor_selection() {
        let (_dir, store, ambient) = fixture();
        let account = store.create(Vendor::Claude, "Work").expect("account");
        assert!(store.select(Vendor::Codex, Some(&account.id)).is_err());
        let old = store
            .prepare(Vendor::Claude, "old", None, &ambient, true, true)
            .expect("ambient");
        store.bind_native(&old, "collision").expect("old alias");
        store
            .select(Vendor::Claude, Some(&account.id))
            .expect("select");
        let new = store
            .prepare(Vendor::Claude, "new", None, &ambient, true, true)
            .expect("managed");
        assert!(store.bind_native(&new, "collision").is_err());
        assert!(store
            .prepare(
                Vendor::Claude,
                "new",
                Some("collision"),
                &ambient,
                true,
                true
            )
            .is_err());
        assert!(store
            .transcript_home(Vendor::Claude, Some("new"), Some("collision"))
            .is_err());
        let codex = store
            .prepare(Vendor::Codex, "new", None, &ambient, true, true)
            .expect("different vendor");
        store
            .bind_native(&codex, "collision")
            .expect("vendor scoped");
    }

    #[test]
    fn login_reservation_blocks_selected_account_but_allows_other_writers() {
        let (_dir, store, ambient) = fixture();
        let account = store.create(Vendor::Claude, "Work").expect("account");
        store.select(Vendor::Claude, Some(&account.id)).unwrap();
        store
            .login(Vendor::Claude, &account.id, |_| {
                assert!(store
                    .prepare(Vendor::Claude, "blocked", None, &ambient, true, true)
                    .is_err());
                store.create(Vendor::Codex, "independent writer").unwrap();
                Ok(())
            })
            .expect("reserved login");
        store
            .prepare(Vendor::Claude, "allowed", None, &ambient, true, true)
            .expect("released");
    }

    #[test]
    fn another_accounts_login_does_not_block_live_aliases_or_erase_concurrent_edits() {
        let (_dir, store, ambient) = fixture();
        let active = store.create(Vendor::Claude, "Active").unwrap();
        store.select(Vendor::Claude, Some(&active.id)).unwrap();
        let launch = store
            .prepare(Vendor::Claude, "active-chat", None, &ambient, true, true)
            .unwrap();
        let logging_in = store.create(Vendor::Claude, "Logging in").unwrap();
        store.select(Vendor::Claude, Some(&logging_in.id)).unwrap();
        store
            .login(Vendor::Claude, &logging_in.id, |_| {
                store.bind_native(&launch, "corrected-native-id")?;
                assert!(store
                    .prepare(Vendor::Claude, "blocked", None, &ambient, true, true)
                    .is_err());
                assert!(store
                    .login::<()>(Vendor::Claude, &logging_in.id, |_| panic!(
                        "overlapping login"
                    ))
                    .is_err());
                store.create(Vendor::Codex, "Concurrent account")?;
                store.retire(Vendor::Claude, &logging_in.id)?;
                Ok(())
            })
            .unwrap();
        assert_eq!(
            store
                .transcript_home(Vendor::Claude, None, Some("corrected-native-id"))
                .unwrap(),
            Some(launch.home)
        );
        let index = store.list().unwrap();
        assert!(index
            .accounts
            .iter()
            .any(|account| account.name == "Concurrent account"));
        let account = index
            .accounts
            .iter()
            .find(|account| account.id == logging_in.id)
            .unwrap();
        assert!(account.retired && !account.login_pending);
        assert!(index.selected.is_empty());
    }

    #[test]
    fn another_state_directorys_managed_home_is_not_an_ambient_account() {
        let (dir, store, _) = fixture();
        let other = ProviderAccounts::new(dir.path().join("other-state"));
        for vendor in [Vendor::Claude, Vendor::Codex] {
            let account = other.create(vendor, "Foreign managed account").unwrap();
            let home = other.home(vendor, &account.id).unwrap();
            for candidate in [&home, &home.join("missing")] {
                assert!(
                    store
                        .prepare(vendor, "untrusted", None, candidate, true, false)
                        .is_err(),
                    "foreign managed home was classified as ambient: {}",
                    candidate.display()
                );
            }
            #[cfg(unix)]
            {
                let alias = dir
                    .path()
                    .join(format!("foreign-{}", vendor_wire_name(vendor)));
                std::os::unix::fs::symlink(&home, &alias).unwrap();
                assert!(store.validate_ambient_home(&alias).is_err());
            }
        }
        let mixed_case = dir
            .path()
            .join("other-state/Provider-Accounts/claude/synthetic");
        std::fs::create_dir_all(&mixed_case).unwrap();
        assert!(store.validate_ambient_home(&mixed_case).is_err());
    }

    #[test]
    fn live_native_alias_registration_waits_for_a_short_metadata_transaction() {
        let (_dir, store, ambient) = fixture();
        let launch = store
            .prepare(Vendor::Claude, "chat", None, &ambient, true, true)
            .unwrap();
        let held = store.lock().unwrap();
        let worker_store = store.clone();
        let (entered, ready) = std::sync::mpsc::channel();
        let (send, receive) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            entered.send(()).unwrap();
            send.send(worker_store.bind_native(&launch, "late-native-id"))
                .unwrap();
        });
        ready.recv().unwrap();
        let while_locked = receive.recv_timeout(std::time::Duration::from_millis(100));
        drop(held);
        worker.join().unwrap();
        assert!(
            matches!(
                while_locked,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ),
            "ordinary contention was treated as a custody conflict: {while_locked:?}"
        );
        receive.recv().unwrap().unwrap();
        assert_eq!(
            store
                .transcript_home(Vendor::Claude, None, Some("late-native-id"))
                .unwrap(),
            Some(ambient)
        );
    }

    #[test]
    fn an_untrusted_native_id_cannot_adopt_or_seal_a_managed_account() {
        let (_dir, store, ambient) = fixture();
        let account = store.create(Vendor::Claude, "Work").expect("account");
        store
            .select(Vendor::Claude, Some(&account.id))
            .expect("select");
        assert!(store
            .prepare(Vendor::Claude, "untrusted-new", None, &ambient, true, false)
            .is_err());
        assert!(!store.list().expect("list").accounts[0].sealed);
        let owner = store
            .prepare(Vendor::Claude, "owner", None, &ambient, true, true)
            .expect("owner");
        store
            .bind_native(&owner, "owner-native")
            .expect("native alias");
        assert!(store
            .prepare(
                Vendor::Claude,
                "untrusted-fork",
                Some("owner-native"),
                &ambient,
                true,
                false
            )
            .is_err());
        assert!(store
            .prepare(
                Vendor::Claude,
                "owner",
                Some("owner-native"),
                &ambient,
                true,
                false
            )
            .is_err());
        assert!(store
            .read_pin("cadre", Vendor::Claude, "untrusted-new")
            .expect("read")
            .is_none());
        assert!(store
            .read_pin("cadre", Vendor::Claude, "untrusted-fork")
            .expect("read")
            .is_none());
    }

    #[test]
    fn managed_home_cannot_be_adopted_as_an_ambient_override() {
        let (_dir, store, _) = fixture();
        for vendor in [Vendor::Claude, Vendor::Codex] {
            let account = store.create(vendor, "Work").unwrap();
            let home = store.home(vendor, &account.id).unwrap();
            assert!(store
                .prepare(vendor, "untrusted-ambient", None, &home, true, false)
                .is_err());
            assert!(store
                .prepare(
                    vendor,
                    "missing-child",
                    None,
                    &home.join("missing"),
                    true,
                    false
                )
                .is_err());
            #[cfg(unix)]
            {
                let alias = _dir
                    .path()
                    .join(format!("alias-{}", vendor_wire_name(vendor)));
                std::os::unix::fs::symlink(&home, &alias).unwrap();
                assert!(store
                    .prepare(vendor, "untrusted-alias", None, &alias, true, false)
                    .is_err());
            }
        }
    }

    #[test]
    fn interrupted_login_reservation_prevents_launch_and_relogin_after_lock_release() {
        let (_dir, store, ambient) = fixture();
        let account = store.create(Vendor::Claude, "Work").unwrap();
        store.select(Vendor::Claude, Some(&account.id)).unwrap();
        let interrupted = std::panic::catch_unwind(|| {
            let _ = store.login::<()>(Vendor::Claude, &account.id, |_| {
                panic!("parent terminated while vendor survives")
            });
        });
        assert!(interrupted.is_err());
        assert!(store
            .prepare(Vendor::Claude, "after-crash", None, &ambient, true, true)
            .is_err());
        assert!(store
            .login::<()>(Vendor::Claude, &account.id, |_| panic!(
                "must never retry a potentially live login"
            ))
            .is_err());
        assert!(!store.list().unwrap().accounts[0].sealed);
    }

    #[test]
    fn invalid_and_oversized_metadata_fails_without_replacement() {
        for payload in [
            "{broken".to_owned(),
            " ".repeat(MAX_INDEX_BYTES as usize + 1),
            "{\"schema\":99,\"revision\":\"v\",\"accounts\":[],\"selected\":{}}".to_owned(),
        ] {
            let (_dir, store, _ambient) = fixture();
            store.list().expect("initialize");
            let path = store.root().join("index.json");
            std::fs::write(&path, &payload).expect("fixture");
            assert!(store.list().is_err());
            assert!(store.create(Vendor::Claude, "Work").is_err());
            assert_eq!(std::fs::read_to_string(path).expect("untouched"), payload);
        }
    }

    #[test]
    fn corrupt_missing_and_symlinked_pins_never_fall_back_to_another_account() {
        let (_dir, store, ambient) = fixture();
        let account = store.create(Vendor::Claude, "Work").expect("account");
        store
            .select(Vendor::Claude, Some(&account.id))
            .expect("select");
        let launch = store
            .prepare(Vendor::Claude, "chat", None, &ambient, true, true)
            .expect("pin");
        store.bind_native(&launch, "native").expect("native");
        std::fs::remove_dir_all(&launch.home).expect("remove home");
        assert!(store
            .prepare(Vendor::Claude, "chat", None, &ambient, true, true)
            .is_err());
        assert!(store
            .transcript_home(Vendor::Claude, Some("chat"), Some("native"))
            .is_err());
        let path = store
            .pin_path("cadre", Vendor::Claude, "chat")
            .expect("pin path");
        std::fs::write(path, "corrupt").expect("corruption");
        assert!(store
            .prepare(Vendor::Claude, "chat", None, &ambient, true, true)
            .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn custody_is_private_and_refuses_symlinks_without_touching_targets() {
        use std::os::unix::fs::{symlink, PermissionsExt as _};
        let (dir, store, _ambient) = fixture();
        let account = store.create(Vendor::Codex, "Work").expect("account");
        for path in [
            store.root(),
            store.root().join("codex"),
            store.home(Vendor::Codex, &account.id).expect("home"),
        ] {
            assert_eq!(
                std::fs::metadata(path).expect("mode").permissions().mode() & 0o777,
                0o700
            );
        }
        assert_eq!(
            std::fs::metadata(store.root().join("index.json"))
                .expect("index mode")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        let target = dir.path().join("untouched");
        std::fs::write(&target, "sentinel").expect("sentinel");
        std::fs::remove_file(store.root().join("index.json")).expect("unlink index");
        symlink(&target, store.root().join("index.json")).expect("link");
        assert!(store.list().is_err());
        assert!(store.create(Vendor::Claude, "No").is_err());
        assert_eq!(std::fs::read_to_string(target).expect("target"), "sentinel");
    }

    #[test]
    fn only_generated_ids_supported_vendors_and_bounded_labels_are_accepted() {
        let (_dir, store, _ambient) = fixture();
        assert!(store.create(Vendor::Gemini, "Unsupported").is_err());
        for name in [
            "",
            " leading",
            "trailing ",
            "control\ncharacter",
            &"x".repeat(65),
        ] {
            assert!(store.create(Vendor::Claude, name).is_err());
        }
        for id in [
            "../outside",
            "/tmp",
            "x",
            "01234567-ABCD-4000-8000-000000000000",
        ] {
            assert!(store.home(Vendor::Claude, id).is_err());
        }
    }
}
