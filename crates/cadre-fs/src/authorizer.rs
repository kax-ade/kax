//! # Daemon-side filesystem authorization (D2)
//!
//! The enforcing copy of the check. `packages/client/src/fs/sandbox.ts` keeps its own for fast
//! feedback, but that one is **advisory**: it runs in a webview that a compromise owns, and it has
//! no idea who the requester is. This one runs where the files are.
//!
//! Three rules, in order:
//!
//! 1. **Grants are roots, never paths.** A project, a checkout, a worktree, a session cwd. There is
//!    no way to grant `/etc/passwd` and no way to grant `**`.
//! 2. **Deny by default, with one stated exception.** A path under no granted root is refused —
//!    including when no policy is configured at all, which is why [`crate::FsManager`] without an
//!    authorizer answers every root-scoped operation with `no-policy` rather than serving it. The
//!    exception is an **owner reading** such a path, and only where the daemon has asked for it
//!    with [`FsAuthorizer::with_unscoped_owner_reads`], so that a file named in a conversation can
//!    be opened wherever it is; see [`unscoped_read`] for what bounds that, what it costs, and why
//!    it is temporary. Writes and non-owner roles are unaffected, and the flag is off by default.
//!    Above all of it sits a **floor**: [`FsAuthorizer::with_protected_roots`] names places no
//!    caller may reach, checked *before* the grants and applying to every role and both accesses.
//!    A grant cannot override it, which is the whole point — grants come from projects, worktrees
//!    and session working directories, none of which were validated, so the daemon's own state
//!    directory was one badly chosen `cwd` away from being readable and writable.
//! 3. **Roles decide read versus write**, and they are the roles that already exist. `observer`
//!    (the relay's `viewer`) reads; `collaborator` and `owner` (`member` and above) write. No
//!    second ACL: a filesystem-specific permission list would be a second permission system to
//!    keep coherent with the first, and per-request approval would mean a prompt per directory
//!    expansion (decisions doc §2.3).
//!
//! # Who this protects against, and who it does not
//!
//! Stated here because the controls below are easy to mistake for more than they are, and the
//! mistake is the dangerous direction.
//!
//! **Enforced:** every route that goes through `fs.*` — the desktop UI, a browser tab, a relay
//! peer, a plugin. That is what this file decides, and [`FsAuthorizer::with_protected_roots`] is a
//! floor under all of it.
//!
//! **Not enforced, and not enforceable here: the agent.** Claude or Codex runs as the *same OS
//! user* as the daemon and reads files with its own tools; it never enters this crate, so nothing
//! in it constrains what the agent can open. `cadre-shell`'s authorizer states the same limit for
//! the same reason: "there is no unforgeable distinction between the two without OS-level isolation
//! or a privileged local IPC channel, and CADRE has neither."
//!
//! So a protected root keeps the *user interface* out of the daemon's own state directory. It does
//! not keep an agent out, and a reader who takes it for a sandbox will build on a guarantee that is
//! not there. Desktop launches now add a second, complementary boundary around agent-originated
//! child processes: `cadre-process::sandbox` runs those children under the OS sandbox. That still
//! does not replace this authorizer: browser and relay callers, plugins, and the daemon itself use
//! `fs.*` directly, and a child process can never constrain a request that did not start in that
//! child. Keep both layers: the OS sandbox protects the agent process tree, while this authorizer
//! protects the filesystem API and shared-machine access. The state directory also carries a
//! `CLAUDE.md`/`AGENTS.md` notice (`cadred`'s `write_agent_notices`), which is a signpost for a
//! well-behaved agent and nothing more.
//!
//! Refusals are decided **before any syscall**. That is what makes "outside every root"
//! indistinguishable from "outside every root and also absent": the daemon never looked. It also
//! keeps a refusal distinguishable from a miss in the other direction — a denial carries `EACCES`
//! plus a `denied` reason, never `ENOENT`.
//!
//! ## Known limit: containment is by name, not by filesystem object
//!
//! Every test here compares **strings**, resolved through `realpath` but strings all the same, and
//! two names can be one file:
//!
//! - **Namespace aliases.** On Windows `C:\Users\me\.cadre` and `\\localhost\C$\Users\me\.cadre`
//!   name the same directory and canonicalize into different namespaces, so a containment test
//!   comparing them reports no relationship. Mapped drives and volume paths are the same shape of
//!   problem. This is a property of the whole module, not of the protected floor: a grant is
//!   matched the same way.
//! - **Hard links.** `realpath` resolves symbolic links and cannot see that two names share an
//!   inode, so a hard link inside an exempt subtree pointing at a protected file reads as exempt.
//!   Not reachable through this surface — `fs.*` has no operation that creates a link — but it is
//!   reachable by anything else running as this user, which is the same adversary the section above
//!   says this cannot constrain anyway.
//!
//! Closing either properly means identifying files by device and inode (or by
//! `GetFileInformationByHandle`) rather than by path, and doing it on an open handle rather than a
//! name. That is the same change the check-then-use limit below needs, and it is worth doing once.
//!
//! ## Known limit: check-then-use
//!
//! The decision resolves a *path* and the operation then reopens it. Between the two, someone who
//! can already write inside a granted root could replace a directory with a link and redirect the
//! syscall out of it. Closing that properly needs `openat`/`O_NOFOLLOW`, which Windows does not
//! have; Rust exposes neither portably. It is bounded rather than open: performing the swap
//! requires write access inside a root, which a read-only role does not have, so it cannot
//! escalate a viewer — it can only let a writer write somewhere it was already able to reach
//! through the same link on its next request.
//!
//! ## Two places this port is deliberately stricter than the TypeScript
//!
//! Both are recorded here rather than in a commit message because they are the only behavioural
//! differences a caller can observe.
//!
//! 1. **A relative path is refused, not resolved.** `authorize()` in TypeScript begins with
//!    `resolve(path)`, which binds a relative path to the *daemon process's* working directory.
//!    `FsManager.refuseRelative` stops that from being reachable today, but the authorizer is a
//!    public class and anything that calls it directly inherits a hole: with a cwd inside a
//!    granted root, `authorize(requester, "sub/file.txt", "write")` is **allowed**, and which file
//!    that is depends on daemon state the caller cannot see. Here a non-absolute path is under no
//!    root by construction and is refused with `outside-roots`.
//! 2. **A Windows device name is refused.** Not because the TypeScript is weak here — it is not,
//!    libuv's `\\?\` prefixing accidentally protects it — but because Rust's `std::fs` is *not*
//!    protected: a measured `fs.writeFile` to `C:\project\NUL` reports success and discards the
//!    bytes to the null device. This is a hazard the port would have introduced. See
//!    [`crate::paths::has_reserved_device_component`] for the measurement.

use std::sync::Arc;

use cadre_protocol::generated::Role;

use crate::error::FsDenialReason;
use crate::paths::{self, Flavor, PathKind};

/// Read or write. The split the roles decide.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FsAccess {
    Read,
    Write,
}

/// What kind of thing a grant came from. Carried through to `fs.roots` so a client can label it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FsRootKind {
    Project,
    Worktree,
    Checkout,
    Session,
    Other,
}

impl FsRootKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Worktree => "worktree",
            Self::Checkout => "checkout",
            Self::Session => "session",
            Self::Other => "other",
        }
    }
}

/// One grant. `path` is absolute on the daemon's own machine — remote sessions have no local
/// filesystem, so a daemon only ever grants its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FsRootGrant {
    pub id: String,
    pub kind: FsRootKind,
    pub path: String,
    /// Display label for a scoped `fs.roots` listing. Falls back to the path's basename.
    pub name: Option<String>,
}

impl FsRootGrant {
    /// The common case: a grant with no display name of its own.
    #[must_use]
    pub fn new(id: impl Into<String>, kind: FsRootKind, path: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind,
            path: path.into(),
            name: None,
        }
    }
}

/// The identity a connection asserted: relay-stamped over the relay, `client.hello` on a loopback
/// socket. Mirrors `CallerIdentity` in `packages/transport/src/host.ts`.
///
/// Defined here rather than imported because the transport seam this crate needs is two methods
/// wide; see [`crate::reply::ReplyContext`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallerIdentity {
    pub user_id: String,
    pub name: String,
}

/// What the authorizer knows about a caller: the connection it arrived on, and the identity that
/// connection asserted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FsRequester {
    pub connection_id: String,
    pub identity: Option<CallerIdentity>,
}

impl FsRequester {
    #[must_use]
    pub fn local(connection_id: impl Into<String>) -> Self {
        Self {
            connection_id: connection_id.into(),
            identity: None,
        }
    }
}

/// Resolve a requester to one of the existing roles. `None` means "no role" — deny.
pub type FsRoleResolver = Arc<dyn Fn(&FsRequester) -> Option<Role> + Send + Sync>;

/// Every root granted right now.
///
/// Re-read per request: a project added mid-session is usable immediately, and one removed stops
/// being usable immediately. **Synchronous**, where the TypeScript's type is
/// `FsRootGrant[] | Promise<FsRootGrant[]>` — every composition root in the repo returns the array
/// synchronously, the grants are in-memory daemon state, and an `async` here would make the
/// authorizer's ordering guarantee ("roots are not consulted for a caller with no role") depend on
/// a future nobody awaits.
pub type FsRootsSource = Arc<dyn Fn() -> Vec<FsRootGrant> + Send + Sync>;

/// The filesystem lookups the containment check needs, injectable so the escape cases can be
/// tested where the platform refuses to create a symlink.
#[async_trait::async_trait]
pub trait PathProbe: Send + Sync {
    /// Resolve every link in `path`. `Err` for *both* "not there" and "there and unresolvable" —
    /// [`FsAuthorizer`] tells them apart with [`PathProbe::exists`], and the difference is
    /// load-bearing.
    async fn realpath(&self, path: &str) -> std::io::Result<String>;

    /// Does this *name* exist, without following it? A dangling symlink is `true`.
    async fn exists(&self, path: &str) -> bool;
}

/// The real one.
///
/// # Where `canonicalize` differs from Node's `realpath`, measured
///
/// - It returns a `\\?\`-prefixed path on Windows. Stripped, or every comparison against a
///   caller-supplied path fails.
/// - It **expands 8.3 short names** (`C:\PROGRA~1` → `C:\Program Files`); Node's JS `realpath`
///   does not (`realpathSync.native` does). That makes this port's link check strictly better
///   informed. It cannot widen anything, because the textual containment test runs first and
///   already refuses a short-named path against a long-named grant.
#[derive(Debug, Default, Clone, Copy)]
pub struct HostPathProbe;

#[async_trait::async_trait]
impl PathProbe for HostPathProbe {
    async fn realpath(&self, path: &str) -> std::io::Result<String> {
        let resolved = tokio::fs::canonicalize(path).await?;
        Ok(paths::strip_verbatim(&resolved.to_string_lossy()))
    }

    async fn exists(&self, path: &str) -> bool {
        // `symlink_metadata`, never `metadata`: a dangling link is a name that exists, and
        // answering "no" for it is the escape `real_or_ancestor` exists to close.
        tokio::fs::symlink_metadata(path).await.is_ok()
    }
}

/// The verdict on one path.
#[derive(Clone, Debug, PartialEq)]
pub enum FsDecision {
    Allowed {
        root: FsRootGrant,
        path: String,
    },
    Denied {
        reason: FsDenialReason,
        message: &'static str,
    },
}

impl FsDecision {
    #[must_use]
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed { .. })
    }

    fn denied(reason: FsDenialReason) -> Self {
        Self::Denied {
            reason,
            message: reason.message(),
        }
    }
}

/// Roles that may modify the filesystem. `observer` is the relay's `viewer`: read-only.
#[must_use]
pub fn can_write(role: Option<Role>) -> bool {
    matches!(role, Some(Role::Owner | Role::Collaborator))
}

/// The id every out-of-root read is attributed to, so a log can tell them apart from a grant.
pub const UNSCOPED_ROOT_ID: &str = "unscoped";

/// Somewhere no caller may reach, whatever the grants say.
///
/// The daemon's own state directory is the reason this exists: it holds the user's signing key
/// (`user.json`), the machine's account and binding records, and any provider token — none of which
/// is a file a conversation would name, and all of which a grant could otherwise cover. See
/// [`FsAuthorizer::with_protected_roots`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FsProtectedRoot {
    /// Absolute, on the daemon's own machine.
    pub path: String,
    /// Subtrees inside `path` that the protection does **not** cover.
    ///
    /// Sidecar worktrees live under the state directory and are deliberately granted, so the
    /// protection has to be able to say "all of this except that". Without it, protecting
    /// `~/.cadre` would make every worktree checkout unreadable — which is most of what CADRE's
    /// own agents work in.
    pub except: Vec<String>,
}

impl FsProtectedRoot {
    /// A protected root with nothing carved out of it.
    #[must_use]
    pub fn new(path: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            except: Vec::new(),
        }
    }

    /// Carve a subtree out of the protection.
    #[must_use]
    pub fn except(mut self, path: impl Into<String>) -> Self {
        self.except.push(path.into());
        self
    }
}

/// The `root_id` on an [`FsDecision::Allowed`] that came from a daemon-harvested
/// evidence-based per-file grant (#996 §3).
pub const EVIDENCE_FILE_ROOT_ID: &str = "evidence-file";

/// A single-file grant harvested daemon-side from vendor tool inputs (#996 §3).
///
/// Unlike directory roots, a per-file grant authorizes **only that exact canonical file** — never
/// sibling files or directories — and only for the machine's `owner`. By default `writable` is
/// `false` so out-of-project files open read-only and `an_owner_still_may_not_write_outside_every_root`
/// remains invariant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FsFileGrant {
    pub path: String,
    pub writable: bool,
}

impl FsFileGrant {
    #[must_use]
    pub fn read_only(path: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            writable: false,
        }
    }
}

/// Live source of daemon-harvested per-file grants (re-read per request, like [`FsRootsSource`]).
pub type FsFileGrantsSource = Arc<dyn Fn() -> Vec<FsFileGrant> + Send + Sync>;

/// Filesystem object identity (device + inode on Unix), used to enforce containment and the
/// protected-root floor on open file handles — closing hard links and check-then-use swaps (#996 §3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FileIdentity {
    pub dev: u64,
    pub ino: u64,
}

#[cfg(unix)]
#[must_use]
pub fn file_identity_of(meta: &std::fs::Metadata) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt as _;
    Some(FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
    })
}

#[cfg(not(unix))]
#[must_use]
pub fn file_identity_of(_meta: &std::fs::Metadata) -> Option<FileIdentity> {
    None
}

/// Upper bound on files inspected inside protected roots during identity-based floor checks.
/// If a protected tree exceeds this budget, the check fails CLOSED (treats the handle as
/// protected) rather than silently allowing an unverified inode.
const MAX_PROTECTED_IDENTITY_SCAN: usize = 32_768;

/// A path under no root: allowed for an **owner's read** when the daemon asked for that, refused
/// for everything else.
///
/// # Why this exists, and what it costs
///
/// A file named in a chat is opened by clicking it (`packages/client/src/components/openFilePath.ts`),
/// and agents name files outside the project constantly — a scratch file under the temp directory, a
/// config in the home directory, a sibling checkout nobody registered. Every one of those was
/// refused before this, and the refusal reached the reader as a broken link with no way forward
/// short of registering the folder as a project.
///
/// So root-scoping is relaxed, **deliberately and as a stopgap**, along three axes that bound what
/// it gives away:
///
/// 1. **Off unless asked for.** [`FsAuthorizer::with_unscoped_owner_reads`] defaults to `false`, so
///    every other embedding of this crate — and every test in it that is not about this rule — keeps
///    deny-by-default untouched.
/// 2. **`owner` only.** `collaborator` and `observer` keep the old rule exactly. Sharing a machine
///    read-only shares the *project*, and it must not silently become a share of the disk — which is
///    the one property a relaxation like this could spend without anyone noticing.
/// 3. **Reads only.** A write outside every root is still `outside-roots`. Opening a file to look at
///    it is what the feature needs; a webview that can write anywhere on the machine is a much
///    larger hole than one that can read, and nothing in the feature asks for it. This bounds *this
///    rule*, not the owner: a local owner can create a new root (`project.add`, which refuses
///    over-broad roots since #878, or a session whose working directory becomes one, which is not
///    checked) and has an interactive shell, so for a local connection "no write outside every
///    root" is not a security boundary. DESIGN.md §10 states the full reach.
///
/// # What it does cost, stated rather than discovered later
///
/// For an owner's read, the containment machinery above stops applying, because there is no root
/// left to be contained by: `..` traversal, prefix evasion and symlink escape are all *moot* rather
/// than *checked*. That is the actual size of this decision — not "files outside the project can be
/// opened" but "for an owner's read, path containment is no longer enforced at all" — and it is why
/// the flag exists rather than the branch being unconditional.
///
/// The two refusals above this in [`FsAuthorizer::authorize`] are untouched and apply to an owner
/// as much as to anyone: a **relative** path is still refused (resolving one against the daemon's
/// own working directory is the hole the Rust port closed on purpose), and a **Windows reserved
/// device name** is still refused (`std::fs` reports success writing to `C:\project\NUL` and
/// discards the bytes). Neither is about scoping, so neither is relaxed here.
///
/// The client says which side of the line a file is on rather than hiding it: a path outside the
/// project draws with a mark naming the folder and the machine
/// (`packages/client/src/components/transcript/fileLinks.tsx`).
///
/// **This is not the end state.** A real grant model for out-of-project reads is tracked in the
/// follow-up issue linked from `docs/superpowers/specs/2026-09-06-clickable-file-mentions-design.md`
/// §6; until it lands, this function is the whole of the policy and the place to change it.
impl FsAuthorizer {
    /// Evidence-based per-file grant check (#996 §3): owner-only, read-only unless `grant.writable`,
    /// with full `realpath` containment against the exact granted file (never a parent or sibling).
    async fn evidence_file_grant(
        &self,
        role: Role,
        access: FsAccess,
        absolute: &str,
    ) -> Option<FsDecision> {
        let source = self.file_grants.as_ref()?;
        if role != Role::Owner {
            return None;
        }
        let fold = |p: &str| match self.flavor {
            Flavor::Windows => p.to_lowercase(),
            Flavor::Posix => p.to_string(),
        };
        let target_real = if self.resolve_symlinks {
            self.real_or_ancestor(absolute).await?
        } else {
            absolute.to_string()
        };
        let target_key = fold(&target_real);

        for grant in (source)() {
            if access == FsAccess::Write && !grant.writable {
                continue;
            }
            if paths::classify(self.flavor, &grant.path) != PathKind::Absolute {
                continue;
            }
            let lexical_grant = paths::lexical_resolve(self.flavor, &grant.path);
            let grant_real = if self.resolve_symlinks {
                let Some(real) = self.real_or_ancestor(&lexical_grant).await else {
                    continue;
                };
                real
            } else {
                lexical_grant
            };
            if fold(&grant_real) == target_key {
                return Some(FsDecision::Allowed {
                    root: FsRootGrant::new(EVIDENCE_FILE_ROOT_ID, FsRootKind::Other, grant_real),
                    path: absolute.to_string(),
                });
            }
        }
        None
    }

    /// Verify an already-opened file handle (or freshly stat'd metadata) by filesystem identity
    /// `(dev, ino)` (#996 §3).
    ///
    /// Closes two gaps that name-only `realpath` checks cannot see:
    /// 1. **Hard links into a protected root** (e.g., a hard link inside a project pointing to the
    ///    same inode as `~/.cadre/accounts/<id>.json`).
    /// 2. **Check-then-use swaps** between `authorize()` and `File::open()`.
    ///
    /// # Errors
    ///
    /// Returns [`FsDenialReason::OutsideRoots`] if the opened object matches a protected inode,
    /// or [`FsDenialReason::SymlinkEscape`] if the opened handle no longer matches its authorized
    /// target inside the grant.
    pub async fn verify_open_file(
        &self,
        decision: &FsDecision,
        open_meta: &std::fs::Metadata,
    ) -> Result<(), FsDenialReason> {
        let FsDecision::Allowed { root, path } = decision else {
            return Err(FsDenialReason::OutsideRoots);
        };
        let Some(open_id) = file_identity_of(open_meta) else {
            return Ok(());
        };

        // 1. Protected floor by identity: refuse any open handle sharing (dev, ino) with a file
        //    inside a protected root (outside its exempt subtrees such as `worktrees/`).
        if !self.protected.is_empty() && self.matches_protected_identity(open_id).await {
            return Err(FsDenialReason::OutsideRoots);
        }

        // 2. Check-then-use / alias verification: confirm the handle's (dev, ino) still matches
        //    the authorized path and that the path still resolves inside its grant (and outside
        //    every protected root).
        if self.resolve_symlinks {
            if !self.protected.is_empty() && self.is_protected(path).await {
                return Err(FsDenialReason::OutsideRoots);
            }
            let Ok(current_meta) = tokio::fs::metadata(path).await else {
                return Err(FsDenialReason::SymlinkEscape);
            };
            if file_identity_of(&current_meta) != Some(open_id) {
                return Err(FsDenialReason::SymlinkEscape);
            }
            if root.id == EVIDENCE_FILE_ROOT_ID {
                let fold = |p: &str| match self.flavor {
                    Flavor::Windows => p.to_lowercase(),
                    Flavor::Posix => p.to_string(),
                };
                let (real_root, real_path) = futures::future::join(
                    self.real_or_ancestor(&root.path),
                    self.real_or_ancestor(path),
                )
                .await;
                let (Some(real_root), Some(real_path)) = (real_root, real_path) else {
                    return Err(FsDenialReason::SymlinkEscape);
                };
                if fold(&real_root) != fold(&real_path) {
                    return Err(FsDenialReason::SymlinkEscape);
                }
            } else if root.id != UNSCOPED_ROOT_ID && !self.real_contains(root, path).await {
                return Err(FsDenialReason::SymlinkEscape);
            }
        }
        Ok(())
    }

    async fn matches_protected_identity(&self, target: FileIdentity) -> bool {
        let fold = |p: &str| match self.flavor {
            Flavor::Windows => p.to_lowercase(),
            Flavor::Posix => p.to_string(),
        };
        let mut protected_dirs: Vec<(std::path::PathBuf, Vec<String>)> = Vec::new();
        for p in &self.protected {
            let root = paths::lexical_resolve(self.flavor, &p.path);
            let real_root = self.real_or_ancestor(&root).await.unwrap_or(root);
            let mut exempt_roots = Vec::new();
            for ex in &p.except {
                let lex = paths::lexical_resolve(self.flavor, ex);
                let real = self.real_or_ancestor(&lex).await.unwrap_or(lex);
                exempt_roots.push(fold(&real));
            }
            protected_dirs.push((std::path::PathBuf::from(real_root), exempt_roots));
        }
        let flavor = self.flavor;
        tokio::task::spawn_blocking(move || {
            let fold = |p: &str| match flavor {
                Flavor::Windows => p.to_lowercase(),
                Flavor::Posix => p.to_string(),
            };
            let mut scanned = 0usize;
            for (root_dir, exempts) in protected_dirs {
                let mut stack = vec![root_dir];
                while let Some(dir) = stack.pop() {
                    if scanned >= MAX_PROTECTED_IDENTITY_SCAN {
                        // Fail closed: if we could not scan the entire protected root, refuse
                        // rather than assuming the opened inode is outside it.
                        return true;
                    }
                    let Ok(entries) = std::fs::read_dir(&dir) else {
                        continue;
                    };
                    for entry in entries.flatten() {
                        if scanned >= MAX_PROTECTED_IDENTITY_SCAN {
                            return true;
                        }
                        let path = entry.path();
                        let Ok(meta) = std::fs::symlink_metadata(&path) else {
                            continue;
                        };
                        if meta.file_type().is_symlink() {
                            continue;
                        }
                        let path_str = path.to_string_lossy();
                        let norm = fold(&paths::lexical_resolve(flavor, &path_str));
                        if exempts.iter().any(|ex| paths::is_under_root(ex, &norm)) {
                            continue;
                        }
                        scanned += 1;
                        if meta.is_dir() {
                            stack.push(path);
                        } else if file_identity_of(&meta) == Some(target) {
                            return true;
                        }
                    }
                }
            }
            false
        })
        .await
        .unwrap_or(true)
    }

    async fn unscoped_read(&self, role: Role, access: FsAccess, absolute: &str) -> FsDecision {
        if !self.unscoped_owner_reads || role != Role::Owner || access != FsAccess::Read {
            return FsDecision::denied(FsDenialReason::OutsideRoots);
        }
        // No protected-path check here any more: it is a **floor** in `authorize`, above the grant
        // matching, so it applies to every caller and both accesses rather than only to the one
        // branch that reaches this function. See `is_protected`.
        FsDecision::Allowed {
            // The file's own path as the grant. Not its directory: a grant is what the decision was
            // made about, and widening it to a folder would report a scope that was never checked.
            root: FsRootGrant::new(UNSCOPED_ROOT_ID, FsRootKind::Other, absolute.to_string()),
            path: absolute.to_string(),
        }
    }

    /// Is this path somewhere **no caller may reach, by any route**?
    ///
    /// # Why this is a floor and not a branch
    ///
    /// It used to be consulted only from [`FsAuthorizer::unscoped_read`], which runs only when no
    /// grant matched — so it protected nothing the moment a grant *did* match. That was a live
    /// hole, and it needed no privilege to reach: grants come from projects, worktrees and
    /// **session working directories**, and nothing validated those paths. Spawning a session whose
    /// `cwd` was the state directory, or adding it as a project, made the whole of it a granted
    /// root — readable, and *writable* by an owner or collaborator, over a relay included.
    ///
    /// So it is checked in [`FsAuthorizer::authorize`] **before** the grants are consulted at all.
    /// A protected path is refused for every role and both accesses, granted or not.
    ///
    /// # The exemption, and why it is not a loophole
    ///
    /// Sidecar worktrees live *inside* the state directory (`~/.cadre/worktrees`), and they are
    /// deliberately granted — a checkout is exactly what a session is meant to read and write. So a
    /// protected root carries the subtrees it does **not** cover. The exemption is resolved the
    /// same way the protection is, so a link out of `worktrees` and into `accounts` is not exempt.
    ///
    /// # How it compares paths
    ///
    /// **Lexically, case-folded on Windows.** The rest of this module is case-sensitive and gets
    /// away with it because a grant is confirmed a second time against `realpath`. Left
    /// case-sensitive here, `c:/users/you/.cadre/user.json` would not match
    /// `C:\Users\you\.cadre` and would be allowed — bypassed by typing a path in lower case.
    ///
    /// **Then again on the resolved paths.** A lexical prefix test alone is defeated by a symlink
    /// or a Windows junction pointing into the protected directory: `C:\Users\you\notcadre`
    /// shares no prefix with `C:\Users\you\.cadre` and would read straight through it.
    ///
    /// Fails **closed**: a target that exists and will not resolve is treated as protected.
    async fn is_protected(&self, absolute: &str) -> bool {
        if self.protected.is_empty() {
            return false;
        }
        let fold = |path: &str| match self.flavor {
            Flavor::Windows => path.to_lowercase(),
            Flavor::Posix => path.to_string(),
        };
        let lexical = paths::lexical_resolve(self.flavor, absolute);
        let real = self.real_or_ancestor(absolute).await;
        let unfolded = real.as_deref().unwrap_or(&lexical);
        let target = fold(unfolded);

        for protected in &self.protected {
            let root = paths::lexical_resolve(self.flavor, &protected.path);
            let real_root = self.real_or_ancestor(&root).await;
            let root = fold(real_root.as_deref().unwrap_or(&root));
            if !paths::is_under_root(&root, &target) {
                continue;
            }
            if self.exempts(protected, unfolded, &fold).await {
                continue;
            }
            return true;
        }
        false
    }

    /// Does one of this root's carve-outs cover `target`?
    ///
    /// `target` is already resolved, so a link out of the exemption has been followed before it
    /// gets here and cannot smuggle a protected file through. It arrives **unfolded**: only the
    /// protected root's own components are compared case-insensitively, and the exemption's
    /// segments below it exactly — see [`Self::trusted_exemption`].
    async fn exempts(
        &self,
        protected: &FsProtectedRoot,
        target: &str,
        fold: &impl Fn(&str) -> String,
    ) -> bool {
        let target = components(target);
        for except in &protected.except {
            let Some(exemption) = self.trusted_exemption(protected, except, fold).await else {
                continue;
            };
            if exemption.covers(&target, fold) {
                return true;
            }
        }
        false
    }

    /// An exemption's resolved root — **only when resolving it did not move it**.
    ///
    /// # The bypass this exists to close
    ///
    /// An exemption that is trusted wherever it resolves is not an exemption, it is a way in.
    /// Make `~/.cadre/worktrees` a junction to `~/.cadre` and every file in the state directory is
    /// "really inside the exemption"; point it at `~/.cadre/accounts` and that subtree is. Either
    /// way a worktree grant then reads the thing the protection exists to keep.
    ///
    /// So the exemption has to land where it says it does: resolved, it must be the resolved
    /// protected root plus the same trailing segments it had before. That still allows a whole
    /// tree to be redirected consistently — a state directory under macOS's `/var` symlink resolves
    /// to `/private/var` on both sides and matches — while refusing a carve-out that has been
    /// singled out and re-aimed.
    ///
    /// # And it enforces what `except` claims
    ///
    /// It must be a **strict descendant**, so `.except("/")`, `.except(<the root itself>)` and an
    /// unrelated path all yield `None` rather than quietly disabling the protection they were
    /// attached to.
    ///
    /// # Compared component by component, in two halves
    ///
    /// Paths are split on either separator, after [`paths::normalize_path`]. Comparing strings
    /// instead — a prefix built with a hard-coded `/` against a path `lexical_resolve` had spelled
    /// with `\` — never matched on Windows, so the exemption was never trusted there and every
    /// sidecar worktree was refused (#1481).
    ///
    /// The **protected root's** components are compared folded, as [`Self::is_protected`] compares
    /// them, so a drive letter or user folder typed in another case is still the same root. The
    /// **exemption's own segments** below it are compared exactly. Folding those too would make the
    /// carve-out wider than it is on a case-sensitive NTFS directory, where `.cadre\WORKTREES` is a
    /// different directory from `.cadre\worktrees` and would otherwise be exempt with it.
    async fn trusted_exemption(
        &self,
        protected: &FsProtectedRoot,
        except: &str,
        fold: &impl Fn(&str) -> String,
    ) -> Option<Exemption> {
        let root = paths::lexical_resolve(self.flavor, &protected.path);
        let except = paths::lexical_resolve(self.flavor, except);
        let segments = strict_tail(&components(&root), &components(&except), fold)?;
        let real_root = self.real_or_ancestor(&root).await?;
        let real_except = self.real_or_ancestor(&except).await?;
        let real_root = components(&real_root);
        let real_segments = strict_tail(&real_root, &components(&real_except), fold)?;
        (real_segments == segments).then_some(Exemption {
            root: real_root,
            segments,
        })
    }
}

/// A trusted carve-out: the resolved protected root's components, and the exemption's own
/// segments beneath it, spelled exactly.
struct Exemption {
    root: Vec<String>,
    segments: Vec<String>,
}

impl Exemption {
    /// Is `target` (as [`components`]) the exemption or beneath it? The root half folded, the
    /// exemption's segments exact.
    fn covers(&self, target: &[String], fold: &impl Fn(&str) -> String) -> bool {
        let depth = self.root.len() + self.segments.len();
        target.len() >= depth
            && strict_tail(&self.root, &target[..depth], fold).is_some_and(|s| s == self.segments)
    }
}

/// A path as its components, in the spelling [`paths::is_under_root`] compares: either separator,
/// `.` and empty segments dropped.
fn components(path: &str) -> Vec<String> {
    paths::normalize_path(path)
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(str::to_string)
        .collect()
}

/// `path`'s components below `root`, when `path` is a **strict** descendant of it. The root's
/// components are compared folded; the tail is returned as spelled.
fn strict_tail(
    root: &[String],
    path: &[String],
    fold: &impl Fn(&str) -> String,
) -> Option<Vec<String>> {
    if path.len() <= root.len() {
        return None;
    }
    let same_root = root.iter().zip(path).all(|(r, p)| fold(r) == fold(p));
    same_root.then(|| path[root.len()..].to_vec())
}

/// A connection that arrived over a relay uplink.
///
/// The `relay:` prefix is the same one `RelayForwarder.replyContextFor` mints; it cannot be
/// spoofed by a client, because the connection id is assigned by whichever transport accepted the
/// socket.
#[must_use]
pub fn is_relay_connection(connection_id: &str) -> bool {
    connection_id.starts_with("relay:")
}

/// The default mapping for a daemon that is shared over the relay.
///
/// A connection that did not arrive over a relay uplink is the machine's own user — it reached a
/// loopback socket, and on a daemon started with `requireToken` it also read a file only that user
/// can read. It gets `owner`. Everything else is a relay principal whose id the relay stamped, and
/// its role is whatever the machine-level share said, with no fallback: an unknown remote
/// principal has no role and therefore no filesystem access.
#[must_use]
pub fn local_owner_role_resolver<F>(machine_role_for: F) -> FsRoleResolver
where
    F: Fn(&str) -> Option<Role> + Send + Sync + 'static,
{
    Arc::new(move |requester: &FsRequester| {
        if !is_relay_connection(&requester.connection_id) {
            return Some(Role::Owner);
        }
        let user_id = requester.identity.as_ref()?.user_id.as_str();
        machine_role_for(user_id)
    })
}

/// One entry from a grant source. The TypeScript's four shapes (`projectId`/`worktreeId`/`id`/
/// `sessionId`, `path`/`cwd`, `name`/`ref`) collapse to this, because only these three fields are
/// ever read; the kind comes from which slot the source occupies.
#[derive(Clone, Debug)]
pub struct RootSource {
    pub id: String,
    pub path: String,
    pub name: Option<String>,
}

impl RootSource {
    #[must_use]
    pub fn new(id: impl Into<String>, path: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            path: path.into(),
            name: None,
        }
    }
}

type SourceFn = Arc<dyn Fn() -> Vec<RootSource> + Send + Sync>;

/// Assemble the grant list from what the daemon already knows.
///
/// Roots are exactly the things D2 names: projects the user added, worktrees created under them,
/// checkouts, and the cwd of every live session. Nothing here invents a scope — each entry already
/// existed as a first-class object with an id.
#[derive(Default, Clone)]
pub struct FsRootSources {
    projects: Option<SourceFn>,
    worktrees: Option<SourceFn>,
    checkouts: Option<SourceFn>,
    sessions: Option<SourceFn>,
}

impl FsRootSources {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn projects<F: Fn() -> Vec<RootSource> + Send + Sync + 'static>(mut self, f: F) -> Self {
        self.projects = Some(Arc::new(f));
        self
    }

    #[must_use]
    pub fn worktrees<F: Fn() -> Vec<RootSource> + Send + Sync + 'static>(mut self, f: F) -> Self {
        self.worktrees = Some(Arc::new(f));
        self
    }

    #[must_use]
    pub fn checkouts<F: Fn() -> Vec<RootSource> + Send + Sync + 'static>(mut self, f: F) -> Self {
        self.checkouts = Some(Arc::new(f));
        self
    }

    #[must_use]
    pub fn sessions<F: Fn() -> Vec<RootSource> + Send + Sync + 'static>(mut self, f: F) -> Self {
        self.sessions = Some(Arc::new(f));
        self
    }

    /// The re-read-per-call grant list. Order is projects, worktrees, checkouts, sessions, and the
    /// first spelling of a path wins — so a session whose cwd *is* its project's root appears once,
    /// as the project.
    #[must_use]
    pub fn build(self) -> FsRootsSource {
        Arc::new(move || {
            let mut out: Vec<FsRootGrant> = Vec::new();
            let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
            let slots = [
                (&self.projects, FsRootKind::Project),
                (&self.worktrees, FsRootKind::Worktree),
                (&self.checkouts, FsRootKind::Checkout),
                (&self.sessions, FsRootKind::Session),
            ];
            for (source, kind) in slots {
                let Some(source) = source else { continue };
                for item in source() {
                    if item.path.is_empty() {
                        continue;
                    }
                    let key = paths::normalize_path(&item.path);
                    if !seen.insert(key) {
                        continue;
                    }
                    out.push(FsRootGrant {
                        id: item.id,
                        kind,
                        path: item.path,
                        name: item.name,
                    });
                }
            }
            out
        })
    }
}

/// The policy point.
pub struct FsAuthorizer {
    roots_of: FsRootsSource,
    role_for: FsRoleResolver,
    resolve_symlinks: bool,
    probe: Arc<dyn PathProbe>,
    flavor: Flavor,
    unscoped_owner_reads: bool,
    file_grants: Option<FsFileGrantsSource>,
    protected: Vec<FsProtectedRoot>,
    /// The machine user's home directory, for [`Self::grants_to`]'s over-broad test. `None` keeps
    /// only the filesystem-root half of that test.
    home: Option<String>,
}

impl std::fmt::Debug for FsAuthorizer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FsAuthorizer")
            .field("resolve_symlinks", &self.resolve_symlinks)
            .field("flavor", &self.flavor)
            .finish_non_exhaustive()
    }
}

impl FsAuthorizer {
    /// Both arguments are required, and `role_for` deliberately so. A default would be a security
    /// decision made by omission: whichever way it defaulted, some composition root would get a
    /// policy it never stated. [`local_owner_role_resolver`] is the answer for a daemon that is
    /// shared over the relay, and a closure returning `Some(Role::Owner)` is the explicit way to
    /// say "single user, no sharing".
    #[must_use]
    pub fn new(roots: FsRootsSource, role_for: FsRoleResolver) -> Self {
        Self {
            roots_of: roots,
            role_for,
            resolve_symlinks: true,
            probe: Arc::new(HostPathProbe),
            flavor: Flavor::host(),
            unscoped_owner_reads: false,
            file_grants: None,
            protected: Vec::new(),
            home: None,
        }
    }

    /// Register daemon-harvested evidence-based per-file grants (#996 §3).
    ///
    /// Replaces [`Self::with_unscoped_owner_reads`] with exact, `realpath`-checked per-file grants
    /// for files the agent itself touched in this session. Owner-only and read-only by default.
    #[must_use]
    pub fn with_file_grants(mut self, grants: FsFileGrantsSource) -> Self {
        self.file_grants = Some(grants);
        self
    }

    /// The machine user's home directory. A grant at it or above it is never a non-owner's root;
    /// see [`Self::grants_to`].
    #[must_use]
    pub fn with_home_dir(mut self, home: impl Into<String>) -> Self {
        self.home = Some(home.into());
        self
    }

    /// Whether `root` is a root **for this role** (issue #877).
    ///
    /// The grant list is one list for every caller, and it used to be honoured for every caller.
    /// Two kinds of entry in it are the machine owner's alone:
    ///
    /// 1. **Session working directories.** They include every conversation *discovered* on disk —
    ///    mirroring is on by default — so a user who once ran `claude` in `~` had, in effect, shared
    ///    `~` with every observer of the machine. That contradicts the rule [`unscoped_read`] states
    ///    ("sharing a machine read-only shares the *project*"), and it was reachable without any
    ///    privilege. A session CADRE started sits in a project or a worktree, which are granted in
    ///    their own right, so a sharee loses nothing they were meant to have.
    /// 2. **Over-broad paths**: a filesystem root, the home directory, or anything above it. A
    ///    project registered at `/` or `~` shares the disk rather than a project; the owner may work
    ///    there, a sharee may not.
    ///
    /// An owner is unaffected: they could already read anywhere ([`unscoped_read`]), and a session
    /// cwd is still where their writes are allowed.
    fn grants_to(&self, root: &FsRootGrant, role: Role) -> bool {
        if role == Role::Owner {
            return true;
        }
        if root.kind == FsRootKind::Session {
            return false;
        }
        let Some(path) = self.resolved_root(root) else {
            // Not a fully qualified path, so it contains nothing either way.
            return true;
        };
        !self.is_over_broad(&path, self.home.as_deref())
    }

    /// A filesystem root, `home`, or anything above `home`.
    fn is_over_broad(&self, path: &str, home: Option<&str>) -> bool {
        paths::compute_parent(self.flavor, path).is_none()
            || home.is_some_and(|home| paths::is_under_root(path, home))
    }

    /// [`Self::is_over_broad`] on the **resolved** grant and home directory. A grant or a home that
    /// will not resolve is judged as written, which `grants_to` has already done.
    async fn really_over_broad(&self, root: &FsRootGrant) -> bool {
        let Some(root_input) = self.resolved_root(root) else {
            return false;
        };
        let real_home = match &self.home {
            Some(home) => self.real_or_ancestor(home).await,
            None => None,
        };
        match self.real_or_ancestor(&root_input).await {
            Some(real_root) => self.is_over_broad(&real_root, real_home.as_deref()),
            None => false,
        }
    }

    /// Let an **owner read** a path under no granted root. Off unless called.
    ///
    /// Off by default for the reason stated over `new`: a security decision made by omission is one
    /// some composition root gets without stating it. `cadred` turns it on
    /// (`crates/cadred/src/fs.rs`); every other caller — and every test that is not about this
    /// exception — keeps deny-by-default and therefore keeps every containment property this module
    /// has.
    ///
    /// **Independent of [`Self::with_protected_roots`]**, and the separation is the point. This is
    /// an *exception* that widens what one role may read; that is a *floor* that narrows what
    /// anybody may reach. They were one call once, which is exactly how the floor came to apply
    /// only inside the exception — see [`FsAuthorizer::is_protected`].
    ///
    /// See [`unscoped_read`] for what this does and does not give away, and why it is a stopgap
    /// rather than the end state.
    #[must_use]
    pub fn with_unscoped_owner_reads(mut self, allow: bool) -> Self {
        self.unscoped_owner_reads = allow;
        self
    }

    /// Places **no caller may reach**, whatever the grants say. Empty unless called.
    ///
    /// Checked before the grants, for every role and both accesses, so a project or a session `cwd`
    /// pointed at one of these cannot open it. `cadred` passes its own state directory, carving out
    /// the worktree root inside it (`crates/cadred/src/fs.rs`).
    ///
    /// This is a **floor, not a sandbox**: it governs `fs.*`, which is the UI's route to the disk.
    /// An agent runs as the same OS user as the daemon and reads files with its own tools, never
    /// through this crate — see the threat model in the module header.
    #[must_use]
    pub fn with_protected_roots(mut self, protected: Vec<FsProtectedRoot>) -> Self {
        self.protected = protected;
        self
    }

    /// Follow links before deciding. Default **true**.
    ///
    /// Turning it off leaves containment *textual*, and a symlink planted inside a root is then a
    /// hole straight out of it. Only do so where the cost of two `canonicalize` calls per operation
    /// is measured to matter and links are known absent.
    #[must_use]
    pub fn with_symlink_resolution(mut self, resolve: bool) -> Self {
        self.resolve_symlinks = resolve;
        self
    }

    /// Swap the filesystem lookups. For tests, and for a host that resolves links some other way.
    #[must_use]
    pub fn with_probe(mut self, probe: Arc<dyn PathProbe>) -> Self {
        self.probe = probe;
        self
    }

    /// Which platform's path spelling rules apply. Defaults to the host's; overriding it is how
    /// the Windows rules get tested on a POSIX box and vice versa.
    #[must_use]
    pub fn with_flavor(mut self, flavor: Flavor) -> Self {
        self.flavor = flavor;
        self
    }

    #[must_use]
    pub fn flavor(&self) -> Flavor {
        self.flavor
    }

    /// The caller's role, for callers that need it before choosing an operation.
    #[must_use]
    pub fn role_of(&self, requester: &FsRequester) -> Option<Role> {
        (self.role_for)(requester)
    }

    /// The roots this caller may see. An `owner` sees every grant; a sharee sees the projects,
    /// worktrees and checkouts that are not over-broad — never a bare session cwd (issue #877). See
    /// [`Self::grants_to`], which [`Self::authorize`] applies too, so the listing and the decision
    /// cannot disagree.
    #[must_use]
    pub fn roots_for(&self, requester: &FsRequester) -> Vec<FsRootGrant> {
        let Some(role) = self.role_of(requester) else {
            return Vec::new();
        };
        (self.roots_of)()
            .into_iter()
            .filter(|root| self.grants_to(root, role))
            .collect()
    }

    /// Decide one path.
    ///
    /// Order matters and is deliberate: role first (a caller with no role learns nothing about
    /// which roots exist), then containment against the *textual* normalisation, then link
    /// resolution, then the read/write split. Every branch returns before touching the filesystem
    /// except the link resolution, which only runs for a path already proven to be inside a root.
    ///
    /// The read/write split coming **last** is not an accident either: a read-only caller must not
    /// be able to use the write refusal to probe whether a path is inside someone's project, so
    /// "outside every root" has to be the answer even when the role could never have written it.
    /// Pinned by `an_observer_outside_the_roots_gets_the_root_answer_not_the_role_answer`.
    pub async fn authorize(
        &self,
        requester: &FsRequester,
        path: &str,
        access: FsAccess,
    ) -> FsDecision {
        let Some(role) = self.role_of(requester) else {
            return FsDecision::denied(FsDenialReason::NoRole);
        };

        // Unlike the TypeScript, a path that is not fully qualified is not resolved against the
        // daemon's working directory — it is simply under no root. See the module docs.
        let absolute = match paths::classify(self.flavor, path) {
            PathKind::Absolute => paths::lexical_resolve(self.flavor, path),
            PathKind::Relative | PathKind::Unsupported(_) => {
                return FsDecision::denied(FsDenialReason::OutsideRoots)
            }
        };
        // A device name is not a file in the root however the containment test reads. Answered with
        // the same reason and wording as any other refusal, so it is not an oracle for what the
        // daemon does and does not special-case.
        if paths::has_reserved_device_component(self.flavor, &absolute) {
            return FsDecision::denied(FsDenialReason::OutsideRoots);
        }

        // **The floor, above the grants on purpose.** A protected path is refused for every role
        // and both accesses, whether or not something granted it - which is the whole difference
        // between this and where the check used to sit. See `is_protected`.
        //
        // Answered with the ordinary refusal, so a probe cannot tell "this is protected" from "this
        // is outside every root" - the same reason the module header gives for making a refusal
        // indistinguishable from an absence.
        if self.is_protected(&absolute).await {
            return FsDecision::denied(FsDenialReason::OutsideRoots);
        }

        let mut matched = None;
        for root in (self.roots_of)() {
            let contains = self.grants_to(&root, role)
                && self
                    .resolved_root(&root)
                    .is_some_and(|root| paths::is_under_root(&root, &absolute));
            if !contains {
                continue;
            }
            if role != Role::Owner && self.resolve_symlinks && self.really_over_broad(&root).await {
                continue;
            }
            matched = Some(root);
            break;
        }
        let Some(matched) = matched else {
            if let Some(decision) = self.evidence_file_grant(role, access, &absolute).await {
                return decision;
            }
            return self.unscoped_read(role, access, &absolute).await;
        };

        if self.resolve_symlinks && !self.real_contains(&matched, &absolute).await {
            return FsDecision::denied(FsDenialReason::SymlinkEscape);
        }
        if access == FsAccess::Write && !can_write(Some(role)) {
            return FsDecision::denied(FsDenialReason::ReadOnlyRole);
        }
        FsDecision::Allowed {
            root: matched,
            path: absolute,
        }
    }

    async fn real_contains(&self, root: &FsRootGrant, absolute: &str) -> bool {
        let Some(root_input) = self.resolved_root(root) else {
            return false;
        };
        let (real_root, real_path) = futures::future::join(
            self.real_or_ancestor(&root_input),
            self.real_or_ancestor(absolute),
        )
        .await;
        let (Some(real_root), Some(real_path)) = (real_root, real_path) else {
            return false;
        };
        paths::is_under_root(&real_root, &real_path)
    }

    /// A grant's path in the same form the request is in, or `None` when the grant is not a
    /// fully qualified path and so contains nothing.
    ///
    /// # Why both layers must resolve the grant, not just the link check
    ///
    /// The TypeScript runs textual containment against `root.path` **as written** and link
    /// resolution against `resolve(root.path)`. Two normalisers on the same string is one too
    /// many, and they disagree in exactly one place: a UNC prefix. `normalize_path` is the shared
    /// wire rule and cannot know that `\\server\share` is indivisible — it sees the components
    /// `server` and `share`, so `..` pops the share off. `lexical_resolve` does know, and clamps.
    ///
    /// A grant of `\\server\share\..` therefore normalises to `/server`, under which
    /// `\\server\other\secret.txt` is textually contained — an escape into a *different share*.
    /// The link-resolution layer catches it (its root is the clamped `\\server\share`), so this
    /// was never reachable with the default configuration, but it is reachable with
    /// [`FsAuthorizer::with_symlink_resolution`] off, and a containment layer that depends on a
    /// later layer to be correct is not a containment layer. Resolving here makes both layers
    /// agree by construction.
    ///
    /// Fixing `normalize_path` instead was rejected: it is imported by a browser bundle and by the
    /// client's advisory copy of this check, and making the daemon's answer differ from theirs is
    /// the failure that shared module exists to prevent.
    ///
    /// Found by an independent review pass; pinned by
    /// `a_unc_grant_that_climbs_past_its_share_does_not_reach_a_sibling_share`.
    fn resolved_root(&self, root: &FsRootGrant) -> Option<String> {
        match paths::classify(self.flavor, &root.path) {
            PathKind::Absolute => Some(paths::lexical_resolve(self.flavor, &root.path)),
            PathKind::Relative | PathKind::Unsupported(_) => None,
        }
    }

    /// `realpath` of the longest existing prefix, with the missing tail re-appended verbatim, or
    /// `None` when a component exists but will not resolve.
    ///
    /// That distinction is the whole point. `realpath` fails for two very different reasons: the
    /// name is not there, or the name *is* there and does not resolve — a broken link being the
    /// usual case. Treating the second like the first is an escape: for `root/link ->
    /// /outside/absent`, `realpath(root/link)` fails, and "assume a missing component" would
    /// re-append `link` and conclude the path is inside the root. A write would then follow the
    /// link and create `/outside/absent`. So a name that exists and will not resolve is refused,
    /// which also removes the existence oracle the two behaviours would otherwise form.
    async fn real_or_ancestor(&self, path: &str) -> Option<String> {
        let mut tail: Vec<String> = Vec::new();
        let mut probe = path.to_string();
        loop {
            match self.probe.realpath(&probe).await {
                Ok(real) => {
                    let mut out = real;
                    for name in tail.iter().rev() {
                        out = paths::join_child(self.flavor, &out, name);
                    }
                    return Some(out);
                }
                Err(_) => {
                    if self.probe.exists(&probe).await {
                        return None;
                    }
                    let parent = paths::dirname(self.flavor, &probe);
                    if parent == probe {
                        // Root of the volume and still nothing resolvable: nothing to learn, use
                        // the input. The textual check has already passed, so this is not a
                        // fail-open — it is a fall-back to it.
                        return Some(path.to_string());
                    }
                    tail.push(paths::basename(self.flavor, &probe));
                    probe = parent;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    const LOCAL: &str = "conn-1";
    const REMOTE: &str = "relay:m1:u-remote";

    fn local() -> FsRequester {
        FsRequester::local(LOCAL)
    }

    fn remote() -> FsRequester {
        FsRequester {
            connection_id: REMOTE.to_string(),
            identity: Some(CallerIdentity {
                user_id: "u-remote".into(),
                name: "R".into(),
            }),
        }
    }

    fn roots_of(grants: Vec<FsRootGrant>) -> FsRootsSource {
        Arc::new(move || grants.clone())
    }

    fn role_of(role: Option<Role>) -> FsRoleResolver {
        Arc::new(move |_: &FsRequester| role)
    }

    /// A probe over a fixed link table: `from` resolves to `to`, prefixes included. Everything
    /// else resolves to itself, and `exists` answers from an explicit set — which is what lets the
    /// dangling-link case be tested on a machine that refuses to create one.
    struct MapProbe {
        links: Vec<(String, String)>,
        unresolvable: Vec<String>,
        exists: Vec<String>,
        seen: Mutex<Vec<String>>,
        missing: Vec<String>,
    }

    impl MapProbe {
        fn new() -> Self {
            Self {
                links: Vec::new(),
                unresolvable: Vec::new(),
                exists: Vec::new(),
                seen: Mutex::new(Vec::new()),
                missing: Vec::new(),
            }
        }
        fn link(mut self, from: &str, to: &str) -> Self {
            self.links.push((from.to_string(), to.to_string()));
            self
        }
        /// A name that exists and will not resolve — a dangling link.
        fn dangling(mut self, path: &str) -> Self {
            self.unresolvable.push(path.to_string());
            self.exists.push(path.to_string());
            self
        }
        /// A name that does not exist at all: `realpath` fails, `exists` says no.
        fn absent(mut self, path: &str) -> Self {
            self.missing.push(path.to_string());
            self
        }
    }

    #[async_trait::async_trait]
    impl PathProbe for MapProbe {
        async fn realpath(&self, path: &str) -> std::io::Result<String> {
            self.seen.lock().unwrap().push(path.to_string());
            if self.unresolvable.iter().any(|p| p == path) || self.missing.iter().any(|p| p == path)
            {
                return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
            }
            for (from, to) in &self.links {
                if path == from {
                    return Ok(to.clone());
                }
                for sep in ['\\', '/'] {
                    let prefix = format!("{from}{sep}");
                    if let Some(rest) = path.strip_prefix(&prefix) {
                        return Ok(format!("{to}{sep}{rest}"));
                    }
                }
            }
            Ok(path.to_string())
        }

        async fn exists(&self, path: &str) -> bool {
            self.exists.iter().any(|p| p == path)
        }
    }

    fn authorizer(grants: Vec<FsRootGrant>, role: Option<Role>) -> FsAuthorizer {
        FsAuthorizer::new(roots_of(grants), role_of(role)).with_flavor(Flavor::Posix)
    }

    fn project() -> FsRootGrant {
        FsRootGrant::new("p1", FsRootKind::Project, "/srv/project")
    }

    // ---------------------------------------------------------------- //
    // Rule 1: grants are roots
    // ---------------------------------------------------------------- //

    #[tokio::test]
    async fn allows_a_path_inside_a_granted_root() {
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_symlink_resolution(false);
        let decision = authz
            .authorize(&local(), "/srv/project/inside.txt", FsAccess::Read)
            .await;
        match decision {
            FsDecision::Allowed { root, path } => {
                assert_eq!(root.id, "p1");
                assert_eq!(path, "/srv/project/inside.txt");
            }
            other => panic!("expected allowed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn allows_the_root_itself() {
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_symlink_resolution(false);
        assert!(authz
            .authorize(&local(), "/srv/project", FsAccess::Read)
            .await
            .is_allowed());
    }

    #[tokio::test]
    async fn refuses_a_path_under_no_known_root() {
        let authz = authorizer(vec![project()], Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/srv/elsewhere/secret.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    // ---------------------------------------------------------------- //
    // Rule 2: deny by default
    // ---------------------------------------------------------------- //

    #[tokio::test]
    async fn refuses_when_there_are_no_roots_at_all() {
        let authz = authorizer(vec![], Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/srv/project/inside.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    // ---------------------------------------------------------------- //
    // Rule 2, the stated exception: an owner's read outside every root
    // ---------------------------------------------------------------- //

    /// The same authorizer with the exception turned on, which is how `cadred` builds it.
    fn unscoped(grants: Vec<FsRootGrant>, role: Option<Role>) -> FsAuthorizer {
        authorizer(grants, role).with_unscoped_owner_reads(true)
    }

    #[tokio::test]
    async fn an_owner_reads_a_path_outside_every_root_when_the_daemon_asked_for_that() {
        let authz = unscoped(vec![project()], Some(Role::Owner)).with_symlink_resolution(false);
        let decision = authz
            .authorize(&local(), "/tmp/scratch/report.md", FsAccess::Read)
            .await;
        assert_eq!(
            decision,
            FsDecision::Allowed {
                root: FsRootGrant::new(
                    UNSCOPED_ROOT_ID,
                    FsRootKind::Other,
                    "/tmp/scratch/report.md"
                ),
                path: "/tmp/scratch/report.md".to_string(),
            }
        );
    }

    /// The flag is the whole difference: identical request, default authorizer, old answer. This is
    /// what keeps every other test in this file meaningful.
    #[tokio::test]
    async fn the_same_read_is_refused_by_default() {
        let authz = authorizer(vec![project()], Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/tmp/scratch/report.md", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// Sharing a machine shares the project, never the disk — the property the `owner` scoping
    /// exists to keep. A `collaborator` may write inside a root, so this is not about write access.
    #[tokio::test]
    async fn a_collaborator_and_an_observer_are_still_refused_outside_the_roots() {
        for role in [Role::Collaborator, Role::Observer] {
            let authz = unscoped(vec![project()], Some(role));
            assert_eq!(
                authz
                    .authorize(&remote(), "/tmp/scratch/report.md", FsAccess::Read)
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{role:?} read outside every root"
            );
        }
    }

    #[tokio::test]
    async fn an_owner_still_may_not_write_outside_every_root() {
        let authz = unscoped(vec![project()], Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/tmp/scratch/report.md", FsAccess::Write)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// The two refusals that are correctness rather than scoping survive the exception. A relative
    /// path would otherwise be resolved against the daemon's own working directory, and a Windows
    /// device name is a sink that reports success and discards the bytes.
    #[tokio::test]
    async fn the_exception_does_not_reach_a_relative_path_or_a_device_name() {
        let posix = unscoped(vec![project()], Some(Role::Owner));
        assert_eq!(
            posix
                .authorize(&local(), "sub/file.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );

        let windows = FsAuthorizer::new(roots_of(vec![project()]), role_of(Some(Role::Owner)))
            .with_flavor(Flavor::Windows)
            .with_unscoped_owner_reads(true);
        assert_eq!(
            windows
                .authorize(&local(), r"C:\elsewhere\NUL", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// The daemon's own state directory is held back from the exception, and **case does not get
    /// past it**.
    ///
    /// The lower-case spelling is the case that matters: every other comparison in this module is
    /// case-sensitive, so without folding here the exclusion is bypassed by typing the path in a
    /// different case — and what is behind it is the machine's auth key.
    #[tokio::test]
    async fn a_protected_prefix_holds_however_it_is_spelled() {
        let authz = FsAuthorizer::new(roots_of(vec![project()]), role_of(Some(Role::Owner)))
            .with_flavor(Flavor::Windows)
            .with_symlink_resolution(false)
            .with_unscoped_owner_reads(true)
            .with_protected_roots(vec![FsProtectedRoot::new(r"C:\Users\you\.cadre")]);
        for path in [
            r"C:\Users\you\.cadre\state.json",
            r"c:\users\you\.cadre\state.json",
            "C:/Users/you/.cadre/state.json",
            r"C:\Users\you\.cadre\sub\..\state.json",
        ] {
            assert_eq!(
                authz.authorize(&local(), path, FsAccess::Read).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{path} reached the state directory"
            );
        }
        // A sibling that merely shares the prefix as a string is *not* protected - the exclusion is
        // a directory, not a `starts_with`.
        assert!(authz
            .authorize(
                &local(),
                r"C:\Users\you\.cadre-notes\report.md",
                FsAccess::Read
            )
            .await
            .is_allowed());
    }

    /// A link into the protected directory does not get past it either.
    ///
    /// A lexical prefix test alone is defeated by one junction: `C:\Users\you\notcadre` shares no
    /// prefix with `C:\Users\you\.cadre`, so without the `realpath` pass an owner reads the
    /// machine's auth key through it. Windows junctions are exactly the shape an attacker on this
    /// platform can create without privileges, which is why this is probed rather than assumed.
    #[tokio::test]
    async fn a_link_into_the_protected_directory_is_still_refused() {
        let probe = MapProbe::new().link(r"C:\Users\you\notcadre", r"C:\Users\you\.cadre");
        let authz = FsAuthorizer::new(roots_of(vec![project()]), role_of(Some(Role::Owner)))
            .with_flavor(Flavor::Windows)
            .with_probe(Arc::new(probe))
            .with_unscoped_owner_reads(true)
            .with_protected_roots(vec![FsProtectedRoot::new(r"C:\Users\you\.cadre")]);
        assert_eq!(
            authz
                .authorize(
                    &local(),
                    r"C:\Users\you\notcadre\state.json",
                    FsAccess::Read
                )
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    // ---------------------------------------------------------------- //
    // The floor: protected roots, which no grant may override
    // ---------------------------------------------------------------- //

    /// `~/.cadre` as `cadred` protects it: the whole directory, less the worktree root inside it.
    fn state_dir() -> FsProtectedRoot {
        FsProtectedRoot::new("/home/me/.cadre").except("/home/me/.cadre/worktrees")
    }

    fn protecting(grants: Vec<FsRootGrant>, role: Option<Role>) -> FsAuthorizer {
        authorizer(grants, role)
            .with_symlink_resolution(false)
            .with_protected_roots(vec![state_dir()])
    }

    /// **The hole this floor exists to close.**
    ///
    /// Grants come from projects, worktrees and session working directories, and nothing validates
    /// those paths — so a session spawned with `cwd` in the state directory, or that directory added
    /// as a project, granted the whole of it. The protected check used to live inside
    /// `unscoped_read`, which only runs when *no* grant matched, so a grant silently switched the
    /// protection off. `user.json` holds the user's signing key in the clear.
    #[tokio::test]
    async fn a_grant_over_the_state_directory_does_not_open_it() {
        let granted = vec![FsRootGrant::new(
            "s1",
            FsRootKind::Session,
            "/home/me/.cadre",
        )];
        let authz = protecting(granted, Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/home/me/.cadre/user.json", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// And the write half, which is the worse one: a granted state directory was writable by an
    /// owner *and* a collaborator, over a relay included.
    #[tokio::test]
    async fn a_grant_over_the_state_directory_does_not_make_it_writable() {
        let granted = vec![FsRootGrant::new(
            "p1",
            FsRootKind::Project,
            "/home/me/.cadre",
        )];
        for role in [Role::Owner, Role::Collaborator] {
            let authz = protecting(granted.clone(), Some(role));
            assert_eq!(
                authz
                    .authorize(&local(), "/home/me/.cadre/user.json", FsAccess::Write)
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{role:?} wrote the signing key"
            );
        }
    }

    /// The floor is a floor: it does not depend on the out-of-root exception being on.
    #[tokio::test]
    async fn the_floor_holds_with_the_unscoped_exception_off() {
        let authz = protecting(vec![project()], Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/home/me/.cadre/accounts/a.json", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// **Worktrees keep working**, which is the whole reason the protection carries an exemption:
    /// they live inside the state directory by default, and a checkout is exactly what a session is
    /// meant to read and write.
    #[tokio::test]
    async fn a_worktree_inside_the_state_directory_is_still_reachable() {
        let granted = vec![FsRootGrant::new(
            "w1",
            FsRootKind::Worktree,
            "/home/me/.cadre/worktrees/feat-a",
        )];
        let authz = protecting(granted, Some(Role::Owner));
        assert!(authz
            .authorize(
                &local(),
                "/home/me/.cadre/worktrees/feat-a/src/App.tsx",
                FsAccess::Read
            )
            .await
            .is_allowed());
        assert!(authz
            .authorize(
                &local(),
                "/home/me/.cadre/worktrees/feat-a/src/App.tsx",
                FsAccess::Write
            )
            .await
            .is_allowed());
    }

    /// The exemption is not a way back in: `worktrees/../user.json` is the state directory again,
    /// and it is refused however it is spelled.
    #[tokio::test]
    async fn the_worktree_exemption_cannot_be_climbed_out_of() {
        let granted = vec![FsRootGrant::new(
            "w1",
            FsRootKind::Worktree,
            "/home/me/.cadre/worktrees",
        )];
        let authz = protecting(granted, Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(
                    &local(),
                    "/home/me/.cadre/worktrees/../user.json",
                    FsAccess::Read
                )
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// Nor is a link out of it: a worktree containing a symlink to the state directory resolves
    /// back inside the protection, and the exemption only counts for a path that is *really* there.
    #[tokio::test]
    async fn a_link_out_of_the_worktree_exemption_is_refused() {
        let probe =
            MapProbe::new().link("/home/me/.cadre/worktrees/feat-a/peek", "/home/me/.cadre");
        let authz = authorizer(
            vec![FsRootGrant::new(
                "w1",
                FsRootKind::Worktree,
                "/home/me/.cadre/worktrees",
            )],
            Some(Role::Owner),
        )
        .with_probe(Arc::new(probe))
        .with_protected_roots(vec![state_dir()]);
        assert_eq!(
            authz
                .authorize(
                    &local(),
                    "/home/me/.cadre/worktrees/feat-a/peek/user.json",
                    FsAccess::Read
                )
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// **Re-aiming the exemption does not open the protected root.**
    ///
    /// Reported by an independent review of the first version of this floor, which trusted the
    /// exemption wherever it resolved: make `worktrees` a junction to the state directory and every
    /// file in it is "really inside the exemption", so a worktree grant reads the signing key. The
    /// second spelling is the subtler one — the exemption re-aimed at a *sibling* subtree, which is
    /// still a strict descendant of the protected root and so passes any containment test.
    #[tokio::test]
    async fn an_exemption_pointed_back_into_the_protected_root_is_not_trusted() {
        for aimed_at in ["/home/me/.cadre", "/home/me/.cadre/accounts"] {
            let probe = MapProbe::new().link("/home/me/.cadre/worktrees", aimed_at);
            let authz = authorizer(
                vec![FsRootGrant::new(
                    "w1",
                    FsRootKind::Worktree,
                    "/home/me/.cadre/worktrees",
                )],
                Some(Role::Owner),
            )
            .with_probe(Arc::new(probe))
            .with_protected_roots(vec![state_dir()]);
            assert_eq!(
                authz
                    .authorize(
                        &local(),
                        "/home/me/.cadre/worktrees/user.json",
                        FsAccess::Read
                    )
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "exemption aimed at {aimed_at}"
            );
        }
    }

    /// A worktree's own symlink **out** to somewhere harmless is not the floor's business.
    ///
    /// The same review caught this on the other side: judging the exemption on the spelling alone
    /// made `worktrees/feat/vendor -> /opt/vendor` *protected*, because its resolved target is not
    /// under the exemption root — even though it is not in the state directory at all. Deciding on
    /// where the request really is answers both cases with one rule.
    ///
    /// Asserted through the out-of-root read, because that is the state this is about: the path is
    /// under no grant (a link out of a granted root is refused as a `SymlinkEscape`, which is
    /// pre-existing and correct), so what is being checked is that **the floor does not claim it**
    /// before the ordinary rules get their turn.
    #[tokio::test]
    async fn a_worktree_link_out_to_an_unprotected_place_is_not_protected() {
        let probe = MapProbe::new().link("/home/me/.cadre/worktrees/feat-a/vendor", "/opt/vendor");
        let authz = authorizer(vec![project()], Some(Role::Owner))
            .with_probe(Arc::new(probe))
            .with_protected_roots(vec![state_dir()])
            .with_unscoped_owner_reads(true);
        assert!(authz
            .authorize(
                &local(),
                "/home/me/.cadre/worktrees/feat-a/vendor/lib.rs",
                FsAccess::Read
            )
            .await
            .is_allowed());
        // And the state directory beside it is still refused, so this is not the protection simply
        // having stopped working.
        assert_eq!(
            authz
                .authorize(&local(), "/home/me/.cadre/user.json", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    /// An exemption that is not a strict descendant is ignored rather than obeyed.
    ///
    /// `.except("/")` or `.except(<the root itself>)` would otherwise disable the protection it was
    /// attached to — an API footgun the same review named.
    #[tokio::test]
    async fn an_exemption_that_is_not_inside_the_root_disables_nothing() {
        for useless in ["/", "/home/me/.cadre", "/somewhere/else"] {
            let authz = protecting(vec![project()], Some(Role::Owner)).with_protected_roots(vec![
                FsProtectedRoot::new("/home/me/.cadre").except(useless),
            ]);
            assert_eq!(
                authz
                    .authorize(&local(), "/home/me/.cadre/user.json", FsAccess::Read)
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "except({useless}) disabled the protection"
            );
        }
    }

    /// The rest of the state directory stays protected beside the exemption: a sibling that only
    /// shares the exemption's name as a prefix, and a `..` that climbs back out of it.
    #[tokio::test]
    async fn the_posix_worktree_exemption_is_exactly_as_wide_as_the_worktree_root() {
        let granted = vec![FsRootGrant::new(
            "s1",
            FsRootKind::Session,
            "/home/me/.cadre",
        )];
        let authz = protecting(granted, Some(Role::Owner));
        for refused in [
            "/home/me/.cadre/state.json",
            "/home/me/.cadre/worktrees-evil/x",
            "/home/me/.cadre/worktrees/../secrets",
        ] {
            for access in [FsAccess::Read, FsAccess::Write] {
                assert_eq!(
                    authz.authorize(&local(), refused, access).await,
                    FsDecision::denied(FsDenialReason::OutsideRoots),
                    "{refused} was reachable for {access:?}"
                );
            }
        }
    }

    // ---------------------------------------------------------------- //
    // The floor, Windows spellings (issue #1481)
    // ---------------------------------------------------------------- //

    /// `%USERPROFILE%\.cadre` as `cadred` protects it on Windows: `PathBuf::join` spells the
    /// exemption with `\`.
    fn win_state_dir() -> FsProtectedRoot {
        FsProtectedRoot::new(r"C:\Users\you\.cadre").except(r"C:\Users\you\.cadre\worktrees")
    }

    fn win_protecting(grants: Vec<FsRootGrant>) -> FsAuthorizer {
        FsAuthorizer::new(roots_of(grants), role_of(Some(Role::Owner)))
            .with_flavor(Flavor::Windows)
            .with_probe(Arc::new(MapProbe::new()))
            .with_protected_roots(vec![win_state_dir()])
    }

    /// **Issue #1481.** The exemption's prefix was built with a hard-coded `/` against a path
    /// `lexical_resolve` had spelled with `\`, so it never matched on Windows and every sidecar
    /// worktree was refused as "not a workspace granted to you".
    #[tokio::test]
    async fn a_windows_worktree_inside_the_state_directory_is_still_reachable() {
        let authz = win_protecting(vec![FsRootGrant::new(
            "w1",
            FsRootKind::Worktree,
            r"C:\Users\you\.cadre\worktrees\feat-a",
        )]);
        for path in [
            r"C:\Users\you\.cadre\worktrees\feat-a\src\App.tsx",
            // Mixed separators, as a tool or the UI may send them.
            r"C:/Users/you/.cadre/worktrees/feat-a/src/App.tsx",
            r"C:\Users/you\.cadre/worktrees\feat-a/src\App.tsx",
        ] {
            for access in [FsAccess::Read, FsAccess::Write] {
                let decision = authz.authorize(&local(), path, access).await;
                assert!(decision.is_allowed(), "{path} {access:?}: {decision:?}");
            }
        }
    }

    /// The floor folds case on Windows (see `is_protected`), so the exemption must too: a request,
    /// a grant, or the state directory itself spelled in another case is still a worktree.
    #[tokio::test]
    async fn a_windows_worktree_exemption_holds_in_any_case_and_separator() {
        let authz = win_protecting(vec![FsRootGrant::new(
            "w1",
            FsRootKind::Worktree,
            r"c:\users\you\.cadre\worktrees\feat-a",
        )]);
        for access in [FsAccess::Read, FsAccess::Write] {
            let path = "c:/users/you/.cadre/worktrees/feat-a/src/App.tsx";
            let decision = authz.authorize(&local(), path, access).await;
            assert!(decision.is_allowed(), "{path} {access:?}: {decision:?}");
        }
        for path in [
            r"c:\users\you\.cadre\worktrees\feat-a\src\App.tsx",
            "c:/users/you/.cadre/worktrees/feat-a/src/App.tsx",
            r"C:\USERS\you\.CADRE\worktrees\feat-a",
            r"c:\Users\you\.Cadre\worktrees",
        ] {
            assert!(!authz.is_protected(path).await, "{path} was protected");
        }
        // The protection and its exemption spelled in another case than each other.
        let mixed = win_protecting(Vec::new())
            .with_protected_roots(vec![FsProtectedRoot::new("c:/users/you/.CADRE")
                .except(r"C:\Users\you\.cadre\worktrees")]);
        assert!(
            !mixed
                .is_protected(r"C:\Users\you\.cadre\worktrees\feat-a\src\App.tsx")
                .await
        );
        assert!(mixed.is_protected(r"C:\Users\you\.cadre\user.json").await);
    }

    /// And on Windows, too, the exemption is exactly the worktree root and nothing beside it.
    #[tokio::test]
    async fn the_windows_worktree_exemption_is_exactly_as_wide_as_the_worktree_root() {
        let authz = win_protecting(vec![FsRootGrant::new(
            "s1",
            FsRootKind::Session,
            r"C:\Users\you\.cadre",
        )]);
        for refused in [
            r"C:\Users\you\.cadre\state.json",
            r"C:\Users\you\.cadre\worktrees-evil\x",
            r"C:\Users\you\.cadre\worktrees\..\secrets",
            "c:/users/you/.cadre/worktrees/../secrets",
            r"c:\users\you\.cadre\WORKTREES-EVIL\x",
        ] {
            for access in [FsAccess::Read, FsAccess::Write] {
                assert_eq!(
                    authz.authorize(&local(), refused, access).await,
                    FsDecision::denied(FsDenialReason::OutsideRoots),
                    "{refused} was reachable for {access:?}"
                );
            }
        }
        // Against a live exemption, not one that never matches: the worktree root itself is open.
        assert!(authz
            .authorize(
                &local(),
                r"C:\Users\you\.cadre\worktrees\feat-a",
                FsAccess::Write
            )
            .await
            .is_allowed());
    }

    /// **The exemption's own name is compared exactly**, though the protected root's is folded.
    ///
    /// NTFS can be made case-sensitive per directory, and then `.cadre\WORKTREES` is a different
    /// directory from `.cadre\worktrees`. Folding the whole path would exempt it too. On a normal
    /// case-insensitive volume nothing is lost: the target is compared as `realpath` spells it,
    /// which is the case on disk, not the case the request was typed in.
    #[tokio::test]
    async fn a_windows_exemption_does_not_cover_a_differently_cased_sibling() {
        let authz = win_protecting(vec![FsRootGrant::new(
            "s1",
            FsRootKind::Session,
            r"C:\Users\you\.cadre",
        )]);
        for refused in [
            r"C:\Users\you\.cadre\WORKTREES\secret",
            r"c:\users\you\.cadre\Worktrees\feat-a\src\App.tsx",
        ] {
            assert_eq!(
                authz.authorize(&local(), refused, FsAccess::Read).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{refused} was exempt"
            );
        }
        // A request typed in another case that resolves to the real worktree is exempt, because the
        // floor judges where it really is.
        let probe = MapProbe::new().link(
            r"C:\Users\you\.cadre\WORKTREES",
            r"C:\Users\you\.cadre\worktrees",
        );
        let resolved = win_protecting(Vec::new()).with_probe(Arc::new(probe));
        assert!(
            !resolved
                .is_protected(r"C:\Users\you\.cadre\WORKTREES\feat-a\src\App.tsx")
                .await
        );
        // And a `worktrees` junction re-aimed at that differently-cased sibling is not trusted.
        let probe = MapProbe::new().link(
            r"C:\Users\you\.cadre\worktrees",
            r"C:\Users\you\.cadre\WORKTREES",
        );
        let reaimed = win_protecting(Vec::new()).with_probe(Arc::new(probe));
        assert!(
            reaimed
                .is_protected(r"C:\Users\you\.cadre\worktrees\secret")
                .await
        );
    }

    /// The Windows twin of `an_exemption_pointed_back_into_the_protected_root_is_not_trusted`, now
    /// that the comparison it guards actually runs on Windows.
    #[tokio::test]
    async fn a_windows_exemption_junctioned_back_into_the_protected_root_is_not_trusted() {
        for aimed_at in [r"C:\Users\you\.cadre", r"C:\Users\you\.cadre\accounts"] {
            let probe = MapProbe::new().link(r"C:\Users\you\.cadre\worktrees", aimed_at);
            let authz = win_protecting(vec![FsRootGrant::new(
                "w1",
                FsRootKind::Worktree,
                r"C:\Users\you\.cadre\worktrees",
            )])
            .with_probe(Arc::new(probe));
            assert_eq!(
                authz
                    .authorize(
                        &local(),
                        r"C:\Users\you\.cadre\worktrees\user.json",
                        FsAccess::Read
                    )
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "exemption aimed at {aimed_at}"
            );
        }
        // While a whole state directory redirected consistently — a junctioned profile — keeps it.
        let probe = MapProbe::new().link(r"C:\Users\you", r"D:\Profiles\you");
        let moved = win_protecting(Vec::new()).with_probe(Arc::new(probe));
        assert!(
            !moved
                .is_protected(r"C:\Users\you\.cadre\worktrees\feat-a\x")
                .await
        );
        assert!(moved.is_protected(r"C:\Users\you\.cadre\user.json").await);
    }

    /// A protected root that is a volume root: the exemption beneath it works, and one equal to it
    /// disables nothing.
    #[tokio::test]
    async fn an_exemption_under_a_volume_root_is_still_a_strict_descendant() {
        let posix = authorizer(Vec::new(), Some(Role::Owner))
            .with_symlink_resolution(false)
            .with_protected_roots(vec![FsProtectedRoot::new("/").except("/srv/worktrees")]);
        assert!(!posix.is_protected("/srv/worktrees/feat-a/x").await);
        assert!(posix.is_protected("/srv/worktrees-evil/x").await);
        assert!(posix.is_protected("/etc/passwd").await);
        let win = win_protecting(Vec::new())
            .with_protected_roots(vec![FsProtectedRoot::new(r"C:\").except(r"C:\worktrees")]);
        assert!(!win.is_protected(r"c:/worktrees/feat-a/x").await);
        assert!(win.is_protected(r"C:\worktrees-evil\x").await);
        assert!(win.is_protected(r"C:\Windows\win.ini").await);
        for useless in ["/", "//"] {
            let authz = authorizer(Vec::new(), Some(Role::Owner))
                .with_symlink_resolution(false)
                .with_protected_roots(vec![FsProtectedRoot::new("/").except(useless)]);
            assert!(authz.is_protected("/etc/passwd").await, "except({useless})");
        }
    }

    /// An exemption that is not a strict descendant disables nothing, in Windows spelling as well.
    #[tokio::test]
    async fn a_windows_exemption_that_is_not_inside_the_root_disables_nothing() {
        for useless in [
            r"C:\",
            r"C:\Users\you\.cadre",
            "c:/users/you/.cadre/",
            r"C:\Users\you\.cadre\.",
            r"C:\Users\you\.cadre\worktrees\..",
            r"D:\Users\you\.cadre\worktrees",
        ] {
            let authz =
                win_protecting(Vec::new())
                    .with_protected_roots(vec![
                        FsProtectedRoot::new(r"C:\Users\you\.cadre").except(useless)
                    ]);
            assert!(
                authz.is_protected(r"C:\Users\you\.cadre\user.json").await,
                "except({useless}) disabled the protection"
            );
        }
    }

    /// A caller with no role learns nothing, exception or not — the ordering rule at the top of
    /// `authorize`.
    #[tokio::test]
    async fn the_exception_does_not_give_a_roleless_caller_anything() {
        let authz = unscoped(vec![project()], None);
        assert_eq!(
            authz
                .authorize(&remote(), "/tmp/scratch/report.md", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::NoRole)
        );
    }

    #[tokio::test]
    async fn a_grant_is_a_path_not_a_name_to_be_asserted() {
        let authz = authorizer(
            vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                "/srv/never-granted",
            )],
            Some(Role::Owner),
        );
        assert_eq!(
            authz
                .authorize(&local(), "/srv/project/inside.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    #[tokio::test]
    async fn a_present_and_an_absent_path_outside_the_roots_get_the_same_refusal() {
        let authz = authorizer(vec![project()], Some(Role::Owner));
        let present = authz
            .authorize(&local(), "/srv/elsewhere/secret.txt", FsAccess::Read)
            .await;
        let absent = authz
            .authorize(&local(), "/srv/elsewhere/no-such-file.txt", FsAccess::Read)
            .await;
        assert_eq!(present, absent);
    }

    #[tokio::test]
    async fn refuses_a_dotdot_escape_however_it_is_spelled() {
        let authz = authorizer(vec![project()], Some(Role::Owner));
        for escape in [
            "/srv/project/../elsewhere/secret.txt",
            "/srv/project/sub/../../elsewhere/secret.txt",
            "/srv/project/./.././elsewhere/secret.txt",
            "/srv/project//..//elsewhere/secret.txt",
        ] {
            assert_eq!(
                authz.authorize(&local(), escape, FsAccess::Read).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{escape}"
            );
        }
    }

    #[tokio::test]
    async fn refuses_a_sibling_that_merely_shares_the_roots_prefix() {
        let authz = authorizer(vec![project()], Some(Role::Owner));
        assert_eq!(
            authz
                .authorize(&local(), "/srv/project-secrets/x", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    #[tokio::test]
    async fn refuses_a_relative_path_instead_of_resolving_it_against_the_daemons_cwd() {
        let authz = authorizer(vec![project()], Some(Role::Owner));
        for relative in ["sub/file.txt", "../elsewhere/secret.txt", "file.txt", ""] {
            assert_eq!(
                authz.authorize(&local(), relative, FsAccess::Write).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{relative:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_relative_path_is_not_resolved_against_the_daemons_own_working_directory() {
        // The sharp form of divergence 1, and the one the test above does *not* pin: it only shows
        // that these particular strings land outside `/srv/project`, which they would even if the
        // cwd were consulted. Here the grant **is** the daemon's own working directory, so a
        // relative path resolved against it lands squarely inside the root and is allowed — which
        // is exactly what `resolve(path)` in `authorizer.ts` does. Refusing it is the claim.
        //
        // (Found by `mutation-sweep.py`: a mutation that reintroduced cwd resolution left the
        // test above green.)
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let authz = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new("p1", FsRootKind::Project, cwd)]),
            role_of(Some(Role::Owner)),
        );
        for relative in ["Cargo.toml", "src/authorizer.rs", "./Cargo.toml"] {
            assert_eq!(
                authz.authorize(&local(), relative, FsAccess::Read).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{relative:?}"
            );
        }
    }

    // ---------------------------------------------------------------- //
    // Rule 3: roles
    // ---------------------------------------------------------------- //

    #[tokio::test]
    async fn an_observer_reads_and_may_not_write() {
        let authz =
            authorizer(vec![project()], Some(Role::Observer)).with_symlink_resolution(false);
        assert!(authz
            .authorize(&remote(), "/srv/project/inside.txt", FsAccess::Read)
            .await
            .is_allowed());
        assert_eq!(
            authz
                .authorize(&remote(), "/srv/project/inside.txt", FsAccess::Write)
                .await,
            FsDecision::denied(FsDenialReason::ReadOnlyRole)
        );
    }

    #[tokio::test]
    async fn a_collaborator_and_an_owner_write() {
        for role in [Role::Collaborator, Role::Owner] {
            let authz = authorizer(vec![project()], Some(role)).with_symlink_resolution(false);
            assert!(
                authz
                    .authorize(&remote(), "/srv/project/inside.txt", FsAccess::Write)
                    .await
                    .is_allowed(),
                "{role:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_caller_with_no_role_is_refused_before_any_root_is_consulted() {
        let consulted = Arc::new(Mutex::new(false));
        let flag = consulted.clone();
        let authz = FsAuthorizer::new(
            Arc::new(move || {
                *flag.lock().unwrap() = true;
                vec![project()]
            }),
            role_of(None),
        )
        .with_flavor(Flavor::Posix);
        assert_eq!(
            authz
                .authorize(&remote(), "/srv/project/inside.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::NoRole)
        );
        assert!(
            !*consulted.lock().unwrap(),
            "the root list was read for a caller with no role"
        );
    }

    #[tokio::test]
    async fn an_observer_outside_the_roots_gets_the_root_answer_not_the_role_answer() {
        // Ordering, and it is load-bearing: if the read-only refusal came first, a viewer could
        // use a write request as an oracle for whether a path is inside someone's project.
        let authz = authorizer(vec![project()], Some(Role::Observer));
        assert_eq!(
            authz
                .authorize(&remote(), "/srv/elsewhere/secret.txt", FsAccess::Write)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    // ---------------------------------------------------------------- //
    // Issue #877: which grants are a sharee's
    // ---------------------------------------------------------------- //

    /// A discovered conversation's cwd, outside every project, the way mirroring registers one.
    fn discovered_home_session() -> FsRootGrant {
        FsRootGrant::new("mirror-1", FsRootKind::Session, "/home/me")
    }

    fn shared_authz(grants: Vec<FsRootGrant>, role: Role) -> FsAuthorizer {
        authorizer(grants, Some(role))
            .with_probe(Arc::new(MapProbe::new()))
            .with_home_dir("/home/me")
    }

    #[tokio::test]
    async fn a_sharee_cannot_read_under_a_discovered_session_cwd_outside_every_project() {
        for role in [Role::Observer, Role::Collaborator] {
            let authz = shared_authz(vec![project(), discovered_home_session()], role);
            assert_eq!(
                authz
                    .authorize(&remote(), "/home/me/.ssh/id_ed25519", FsAccess::Read)
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{role:?}"
            );
            assert_eq!(
                authz
                    .roots_for(&remote())
                    .into_iter()
                    .map(|root| root.id)
                    .collect::<Vec<_>>(),
                vec!["p1".to_string()],
                "{role:?}: fs.roots offers the project and not the session cwd"
            );
            // ...and the project itself is still theirs.
            assert!(matches!(
                authz
                    .authorize(&remote(), "/srv/project/src/lib.rs", FsAccess::Read)
                    .await,
                FsDecision::Allowed { .. }
            ));
        }
    }

    /// Session roots are not merely dropped from the listing: a session cwd that is not the home
    /// directory, and not under a project, is refused too — the rule is about the kind of grant.
    #[tokio::test]
    async fn a_sharee_is_given_no_session_root_of_any_kind() {
        let session = FsRootGrant::new("s-1", FsRootKind::Session, "/opt/scratch");
        let authz = shared_authz(vec![session], Role::Collaborator);
        assert_eq!(
            authz
                .authorize(&remote(), "/opt/scratch/notes.md", FsAccess::Write)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    #[tokio::test]
    async fn the_owner_keeps_session_roots() {
        let authz = shared_authz(vec![discovered_home_session()], Role::Owner);
        assert!(matches!(
            authz
                .authorize(&remote(), "/home/me/notes.md", FsAccess::Write)
                .await,
            FsDecision::Allowed { .. }
        ));
        assert_eq!(authz.roots_for(&remote()).len(), 1);
    }

    /// A project registered at `/`, at the home directory or above it shares the disk, not a project.
    #[tokio::test]
    async fn an_over_broad_project_is_not_a_sharees_root() {
        for path in ["/", "/home/me", "/home"] {
            let broad = FsRootGrant::new("p-broad", FsRootKind::Project, path);
            let authz = shared_authz(vec![broad.clone()], Role::Observer);
            assert_eq!(
                authz
                    .authorize(&remote(), "/home/me/.aws/credentials", FsAccess::Read)
                    .await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{path}"
            );
            assert!(authz.roots_for(&remote()).is_empty(), "{path}");
            // The owner registered it and may still work in it.
            let owner = shared_authz(vec![broad], Role::Owner);
            assert_eq!(owner.roots_for(&remote()).len(), 1, "{path}");
        }
        // A project *inside* the home directory is an ordinary project.
        let inside = FsRootGrant::new("p-code", FsRootKind::Project, "/home/me/code/app");
        let authz = shared_authz(vec![inside], Role::Observer);
        assert!(matches!(
            authz
                .authorize(&remote(), "/home/me/code/app/README.md", FsAccess::Read)
                .await,
            FsDecision::Allowed { .. }
        ));
    }

    /// A root that *points* at the home directory is the home directory: judged where it resolves,
    /// not only as written, so a registered project later swapped for a link cannot share the disk.
    #[tokio::test]
    async fn a_project_that_links_to_the_home_directory_is_not_a_sharees_root() {
        let probe = MapProbe::new().link("/srv/shared", "/home/me");
        let linked = FsRootGrant::new("p-linked", FsRootKind::Project, "/srv/shared");
        for (target, path) in [
            ("/home/me", "/srv/shared/.ssh/id_ed25519"),
            ("/", "/srv/shared/etc/passwd"),
        ] {
            let probe = MapProbe::new().link("/srv/shared", target);
            let authz = authorizer(vec![linked.clone()], Some(Role::Observer))
                .with_probe(Arc::new(probe))
                .with_home_dir("/home/me");
            assert_eq!(
                authz.authorize(&remote(), path, FsAccess::Read).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{target}"
            );
        }
        // The owner is unaffected, and an ordinary link inside the home directory is still a root.
        let owner = authorizer(vec![linked.clone()], Some(Role::Owner))
            .with_probe(Arc::new(probe))
            .with_home_dir("/home/me");
        assert!(matches!(
            owner
                .authorize(&remote(), "/srv/shared/notes.md", FsAccess::Read)
                .await,
            FsDecision::Allowed { .. }
        ));
        // A narrower grant listed after the linked one still answers for what is under it.
        let nested = FsRootGrant::new("p-app", FsRootKind::Project, "/srv/shared/code/app");
        let authz = authorizer(vec![linked.clone(), nested], Some(Role::Observer))
            .with_probe(Arc::new(MapProbe::new().link("/srv/shared", "/home/me")))
            .with_home_dir("/home/me");
        assert!(matches!(
            authz
                .authorize(&remote(), "/srv/shared/code/app/README.md", FsAccess::Read)
                .await,
            FsDecision::Allowed { .. }
        ));
        assert_eq!(
            authz
                .authorize(&remote(), "/srv/shared/.ssh/id_ed25519", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
        let inside = MapProbe::new().link("/srv/shared", "/home/me/code/app");
        let authz = authorizer(vec![linked], Some(Role::Observer))
            .with_probe(Arc::new(inside))
            .with_home_dir("/home/me");
        assert!(matches!(
            authz
                .authorize(&remote(), "/srv/shared/README.md", FsAccess::Read)
                .await,
            FsDecision::Allowed { .. }
        ));
    }

    #[test]
    fn can_write_follows_the_existing_role_vocabulary() {
        assert!(can_write(Some(Role::Owner)));
        assert!(can_write(Some(Role::Collaborator)));
        assert!(!can_write(Some(Role::Observer)));
        assert!(!can_write(None));
    }

    #[tokio::test]
    async fn roots_for_hides_every_grant_from_a_caller_with_no_role() {
        let authz = authorizer(vec![project()], None);
        assert!(authz.roots_for(&remote()).is_empty());
        let authz = authorizer(vec![project()], Some(Role::Observer));
        assert_eq!(authz.roots_for(&remote()).len(), 1);
    }

    // ---------------------------------------------------------------- //
    // Link resolution
    // ---------------------------------------------------------------- //

    #[tokio::test]
    async fn refuses_a_path_whose_resolved_location_is_outside_the_root() {
        let probe = MapProbe::new().link("/srv/project/escape", "/srv/elsewhere");
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_probe(Arc::new(probe));
        assert_eq!(
            authz
                .authorize(&local(), "/srv/project/escape/secret.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::SymlinkEscape)
        );
    }

    #[tokio::test]
    async fn still_allows_a_sibling_path_that_resolves_where_it_looks() {
        let probe = MapProbe::new().link("/srv/project/escape", "/srv/elsewhere");
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_probe(Arc::new(probe));
        assert!(authz
            .authorize(&local(), "/srv/project/inside.txt", FsAccess::Read)
            .await
            .is_allowed());
    }

    #[tokio::test]
    async fn resolves_the_root_too_so_a_linked_root_contains_its_own_files() {
        let probe = MapProbe::new().link("/srv/linked", "/srv/project");
        let authz = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                "/srv/linked",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Posix)
        .with_probe(Arc::new(probe));
        assert!(authz
            .authorize(&local(), "/srv/linked/inside.txt", FsAccess::Read)
            .await
            .is_allowed());
    }

    #[tokio::test]
    async fn refuses_a_name_that_exists_but_will_not_resolve() {
        // `root/dangling -> /elsewhere/absent`. `realpath` fails because its *target* is missing,
        // and treating that like a missing component would re-append `dangling` and call the path
        // contained — after which a write would follow the link and create the file outside.
        let probe = MapProbe::new().dangling("/srv/project/dangling");
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_probe(Arc::new(probe));
        assert_eq!(
            authz
                .authorize(&local(), "/srv/project/dangling", FsAccess::Write)
                .await,
            FsDecision::denied(FsDenialReason::SymlinkEscape)
        );
    }

    #[tokio::test]
    async fn cannot_be_used_as_an_existence_oracle() {
        // Outside every root either way, and the answer must not depend on whether it resolves.
        let resolvable = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                "/srv/other-root",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Posix)
        .with_probe(Arc::new(MapProbe::new()));
        let dangling = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                "/srv/other-root",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Posix)
        .with_probe(Arc::new(MapProbe::new().dangling("/srv/project/x")));
        assert_eq!(
            resolvable
                .authorize(&local(), "/srv/project/x", FsAccess::Read)
                .await,
            dangling
                .authorize(&local(), "/srv/project/x", FsAccess::Read)
                .await
        );
    }

    #[tokio::test]
    async fn resolves_through_the_nearest_existing_ancestor_for_a_path_not_yet_created() {
        let probe = Arc::new(
            MapProbe::new()
                .absent("/srv/project/a/b/new.txt")
                .absent("/srv/project/a/b")
                .absent("/srv/project/a"),
        );
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_probe(probe.clone());
        assert!(authz
            .authorize(&local(), "/srv/project/a/b/new.txt", FsAccess::Write)
            .await
            .is_allowed());
        assert!(
            probe
                .seen
                .lock()
                .unwrap()
                .iter()
                .any(|p| p == "/srv/project"),
            "the walk never reached the nearest existing ancestor"
        );
    }

    #[tokio::test]
    async fn link_resolution_can_be_turned_off_and_containment_becomes_textual() {
        let probe = MapProbe::new().link("/srv/project/escape", "/srv/elsewhere");
        let authz = authorizer(vec![project()], Some(Role::Owner))
            .with_probe(Arc::new(probe))
            .with_symlink_resolution(false);
        assert!(
            authz
                .authorize(&local(), "/srv/project/escape/secret.txt", FsAccess::Read)
                .await
                .is_allowed(),
            "textually inside: the reason resolution is on by default"
        );
    }

    #[tokio::test]
    async fn a_link_escape_is_worded_exactly_like_any_other_refusal() {
        let probe = MapProbe::new().link("/srv/project/escape", "/srv/elsewhere");
        let authz = authorizer(vec![project()], Some(Role::Owner)).with_probe(Arc::new(probe));
        let via_link = authz
            .authorize(&local(), "/srv/project/escape/secret.txt", FsAccess::Read)
            .await;
        let direct = authz
            .authorize(&local(), "/srv/elsewhere/secret.txt", FsAccess::Read)
            .await;
        let (FsDecision::Denied { message: a, .. }, FsDecision::Denied { message: b, .. }) =
            (&via_link, &direct)
        else {
            panic!("both must be refusals: {via_link:?} {direct:?}");
        };
        assert_eq!(a, b);
    }

    // ---------------------------------------------------------------- //
    // Windows spellings, exercised on any host via the flavor knob
    // ---------------------------------------------------------------- //

    fn win_authorizer(probe: MapProbe) -> FsAuthorizer {
        FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                r"C:\srv\project",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Windows)
        .with_probe(Arc::new(probe))
    }

    #[tokio::test]
    async fn windows_traversal_and_prefix_evasions_are_all_refused() {
        let authz = win_authorizer(MapProbe::new());
        for escape in [
            r"C:\srv\project\..\elsewhere\secret.txt",
            r"C:/srv/project/../elsewhere/secret.txt",
            r"C:\srv\project\sub\..\..\elsewhere\secret.txt",
            r"C:\srv\project-secrets\x",
            // Drive-relative: names a location relative to per-drive process state.
            r"C:srv\project\a.txt",
            // Rooted, no drive: absolute to Node, refused here.
            r"\srv\project\a.txt",
            // Verbatim and device prefixes.
            r"\\?\C:\srv\project\a.txt",
            r"\\.\C:\srv\project\a.txt",
            // A different volume that spells the same after the drive is dropped.
            r"D:\srv\project\a.txt",
            // A UNC share that normalises close to the grant.
            r"\\srv\project\a.txt",
            // Case: NTFS can be case-sensitive per directory, so this is refused, not folded.
            r"C:\SRV\PROJECT\a.txt",
            // 8.3 short name against a long-named grant.
            r"C:\srv\PROJEC~1\a.txt",
        ] {
            assert_eq!(
                authz.authorize(&local(), escape, FsAccess::Read).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{escape} was not refused"
            );
        }
    }

    #[tokio::test]
    async fn windows_device_names_are_refused_even_though_containment_accepts_them() {
        // The second deliberate divergence. Every one of these is textually inside the grant, so
        // containment alone allows them; under Rust's `std::fs` a write to `NUL` then reports
        // success and discards the bytes (measured — `examples/device-probe.rs`), which is a
        // silent-data-loss bug the TypeScript does not have and a naive port would.
        let authz = win_authorizer(MapProbe::new());
        for device in [
            r"C:\srv\project\NUL",
            r"C:\srv\project\nul.txt",
            r"C:\srv\project\CON",
            r"C:\srv\project\COM1",
            r"C:\srv\project\sub\LPT1.log",
        ] {
            assert_eq!(
                authz.authorize(&local(), device, FsAccess::Write).await,
                FsDecision::denied(FsDenialReason::OutsideRoots),
                "{device} was not refused"
            );
        }
        // ...and the refusal is indistinguishable from any other, so it is not an oracle for what
        // the daemon special-cases.
        assert_eq!(
            authz
                .authorize(&local(), r"C:\srv\project\NUL", FsAccess::Write)
                .await,
            authz
                .authorize(&local(), r"C:\srv\elsewhere\x", FsAccess::Write)
                .await
        );
    }

    #[tokio::test]
    async fn windows_dot_padded_components_stay_inside_and_are_allowed() {
        // Measured (`examples/winpath-probe.rs`): neither Node nor Rust folds `.. `, `...` or `. `
        // into a traversal. Refusing them would be inventing a threat; the test is here so that a
        // future change that *does* start folding them fails loudly rather than opening a hole.
        let authz = win_authorizer(MapProbe::new());
        for inside in [
            r"C:\srv\project\.. \x",
            r"C:\srv\project\...\x",
            r"C:\srv\project\a\. \x",
            r"C:\srv\project\a.txt.",
            r"C:\srv\project\a.txt ",
        ] {
            assert!(
                authz
                    .authorize(&local(), inside, FsAccess::Read)
                    .await
                    .is_allowed(),
                "{inside} was refused"
            );
        }
    }

    #[tokio::test]
    async fn a_windows_junction_out_of_the_root_is_refused_like_a_symlink() {
        let authz =
            win_authorizer(MapProbe::new().link(r"C:\srv\project\junction", r"C:\srv\elsewhere"));
        assert_eq!(
            authz
                .authorize(
                    &local(),
                    r"C:\srv\project\junction\secret.txt",
                    FsAccess::Read
                )
                .await,
            FsDecision::denied(FsDenialReason::SymlinkEscape)
        );
    }

    #[tokio::test]
    async fn a_unc_grant_that_climbs_past_its_share_does_not_reach_a_sibling_share() {
        // Symlink resolution is deliberately **off**, because that is the configuration in which
        // the textual layer is the only layer: the point of the test is that containment is
        // correct on its own, not that a later check bails it out. See `resolved_root`.
        let authz = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                r"\\server\share\..",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Windows)
        .with_symlink_resolution(false);
        assert_eq!(
            authz
                .authorize(&local(), r"\\server\other\secret.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
        // ...and the grant still contains its own share, clamped rather than broken.
        assert!(authz
            .authorize(&local(), r"\\server\share\a.txt", FsAccess::Read)
            .await
            .is_allowed());
    }

    #[tokio::test]
    async fn a_grant_spelled_with_dotdot_contains_what_it_resolves_to_and_no_more() {
        let authz = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                r"C:\srv\other\..\project",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Windows)
        .with_symlink_resolution(false);
        assert!(authz
            .authorize(&local(), r"C:\srv\project\a.txt", FsAccess::Read)
            .await
            .is_allowed());
        assert_eq!(
            authz
                .authorize(&local(), r"C:\srv\other\a.txt", FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    #[tokio::test]
    async fn a_short_named_grant_still_contains_its_own_files_once_resolved() {
        // The direction 8.3 names are *allowed* in: the grant itself is short-named, the request
        // matches it textually, and `canonicalize` expands both sides consistently.
        let authz = FsAuthorizer::new(
            roots_of(vec![FsRootGrant::new(
                "p1",
                FsRootKind::Project,
                r"C:\PROGRA~1\proj",
            )]),
            role_of(Some(Role::Owner)),
        )
        .with_flavor(Flavor::Windows)
        .with_probe(Arc::new(
            MapProbe::new().link(r"C:\PROGRA~1", r"C:\Program Files"),
        ));
        assert!(authz
            .authorize(&local(), r"C:\PROGRA~1\proj\a.txt", FsAccess::Read)
            .await
            .is_allowed());
    }

    // ---------------------------------------------------------------- //
    // Against a real filesystem
    // ---------------------------------------------------------------- //

    /// Create a directory link that really exists on disk, target present or not.
    ///
    /// **On Windows this makes a junction, not a symlink, and that is the whole point.**
    /// `std::os::windows::fs::symlink_dir` fails here with `1314 — A required privilege is not
    /// held by the client` unless the process is elevated or Developer Mode is on. The TypeScript
    /// suite's link tests `catch { return; }` on exactly that, so on a normal Windows developer
    /// machine every one of them passes without executing a single assertion — and so did the
    /// first version of these, which is how it was noticed: `mutation-sweep.py` broke
    /// `HostPathProbe::exists` and the "real dangling link" test stayed green.
    ///
    /// A junction needs no privilege (measured — `examples/junction-probe.rs`), is a reparse point
    /// `canonicalize` follows exactly like a symlink, and is the reparse point CADRE actually
    /// meets on Windows: git worktrees and `\Users\Default` are junctions. A *dangling* junction
    /// is legal, which is what makes the "exists but will not resolve" branch testable at all.
    fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
        #[cfg(windows)]
        let r = {
            use std::os::windows::process::CommandExt;
            // `raw_arg`: normal argument escaping would wrap the command in quotes nested inside
            // the ones the paths need, and `cmd` would parse a mangled path.
            let line = format!(r#"mklink /J "{}" "{}""#, link.display(), target.display());
            cadre_process::command("cmd")
                .arg("/c")
                // CREATE_NO_WINDOW: this spawns `cmd` itself, so without it every junction the
                // daemon creates flashes a console window. `CommandExt` is already imported above
                // for `raw_arg`.
                .creation_flags(0x0800_0000)
                .raw_arg(&line)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };
        #[cfg(not(windows))]
        let r = std::os::unix::fs::symlink(target, link).is_ok();
        if !r {
            eprintln!("[cadre-fs] SKIPPED: this host would not create a directory link at all");
        }
        r
    }

    struct TempTree(std::path::PathBuf);
    impl TempTree {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "cadre-authz-{tag}-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(dir.join("project")).unwrap();
            std::fs::create_dir_all(dir.join("elsewhere")).unwrap();
            std::fs::write(dir.join("project/inside.txt"), "in").unwrap();
            std::fs::write(dir.join("elsewhere/secret.txt"), "out").unwrap();
            Self(dir)
        }
        fn at(&self, rel: &str) -> String {
            self.0.join(rel).to_string_lossy().into_owned()
        }
        fn grant(&self) -> FsRootGrant {
            FsRootGrant::new("p1", FsRootKind::Project, self.at("project"))
        }
    }
    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn host_authorizer(grants: Vec<FsRootGrant>) -> FsAuthorizer {
        FsAuthorizer::new(roots_of(grants), role_of(Some(Role::Owner)))
    }

    #[tokio::test]
    async fn real_filesystem_allows_inside_and_refuses_outside() {
        let tree = TempTree::new("basic");
        let authz = host_authorizer(vec![tree.grant()]);
        assert!(authz
            .authorize(&local(), &tree.at("project/inside.txt"), FsAccess::Read)
            .await
            .is_allowed());
        assert_eq!(
            authz
                .authorize(&local(), &tree.at("elsewhere/secret.txt"), FsAccess::Read)
                .await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );
    }

    #[tokio::test]
    async fn real_filesystem_allows_a_file_that_does_not_exist_yet() {
        let tree = TempTree::new("newfile");
        let authz = host_authorizer(vec![tree.grant()]);
        assert!(authz
            .authorize(&local(), &tree.at("project/a/b/new.txt"), FsAccess::Write)
            .await
            .is_allowed());
    }

    #[tokio::test]
    async fn real_filesystem_refuses_a_real_link_out_of_the_root() {
        let tree = TempTree::new("link");
        let link = tree.0.join("project").join("escape");
        assert!(link_dir(&tree.0.join("elsewhere"), &link));
        let authz = host_authorizer(vec![tree.grant()]);
        assert_eq!(
            authz
                .authorize(
                    &local(),
                    &tree.at("project/escape/secret.txt"),
                    FsAccess::Read
                )
                .await,
            FsDecision::denied(FsDenialReason::SymlinkEscape)
        );
    }

    #[tokio::test]
    async fn real_filesystem_allows_a_root_that_is_itself_a_link() {
        let tree = TempTree::new("linkedroot");
        let linked = tree.0.join("linked-project");
        assert!(link_dir(&tree.0.join("project"), &linked));
        let authz = host_authorizer(vec![FsRootGrant::new(
            "p1",
            FsRootKind::Project,
            linked.to_string_lossy().into_owned(),
        )]);
        assert!(authz
            .authorize(
                &local(),
                &tree.at("linked-project/inside.txt"),
                FsAccess::Read
            )
            .await
            .is_allowed());
    }

    #[tokio::test]
    async fn real_filesystem_refuses_a_real_dangling_link_out_of_the_root() {
        // Against the real [`HostPathProbe`], not the injected one. The whole check turns on
        // `exists` using `symlink_metadata` rather than `metadata`: a dangling link is a name that
        // *is there*, and a probe that followed the link would report it absent, re-append the
        // component and authorize the write — which would then follow the link and create
        // `elsewhere/absent.txt` outside the root. An independent review pass raised exactly this
        // as a critical defect on the assumption that `exists` followed links; this is the test
        // that answers it against the real filesystem instead of against the mock.
        let tree = TempTree::new("dangling");
        let link = tree.0.join("project").join("dangling");
        let missing = tree.0.join("elsewhere").join("absent");
        assert!(link_dir(&missing, &link));
        // The shape the whole check turns on, asserted rather than assumed: following the link
        // says "absent", not following it says "here".
        assert!(std::fs::metadata(&link).is_err(), "the link must dangle");
        assert!(
            std::fs::symlink_metadata(&link).is_ok(),
            "the name must still exist"
        );
        let authz = host_authorizer(vec![tree.grant()]);
        assert_eq!(
            authz
                .authorize(&local(), &tree.at("project/dangling"), FsAccess::Write)
                .await,
            FsDecision::denied(FsDenialReason::SymlinkEscape)
        );
        assert!(
            !missing.exists(),
            "nothing may have been created outside the root"
        );
    }

    #[tokio::test]
    async fn a_poison_null_byte_neither_truncates_the_check_nor_reaches_the_syscall() {
        // `\0` truncates a C string; the classic trick is to hide a traversal after one, hoping the
        // check reads the whole string and the syscall reads only the prefix. Both halves are
        // covered here, and both fail closed.
        let tree = TempTree::new("nul");
        let authz = host_authorizer(vec![tree.grant()]);

        // Half one: the traversal is *not* ignored. Nothing in `lexical_resolve` stops at a NUL, so
        // the `..` collapse happens and the path is judged outside the root — refused before any
        // syscall, exactly as the un-poisoned spelling would be.
        let escaping = format!(
            "{}\0/../../elsewhere/secret.txt",
            tree.at("project/inside.txt")
        );
        assert_eq!(
            authz.authorize(&local(), &escaping, FsAccess::Read).await,
            FsDecision::denied(FsDenialReason::OutsideRoots)
        );

        // Half two: a poisoned path that stays inside the root *is* authorized — there is nothing
        // to refuse it for — and the syscall then rejects it outright (measured: `InvalidInput`),
        // so the truncated prefix is never opened either.
        let inside = format!("{}\0/junk", tree.at("project/inside.txt"));
        assert!(authz
            .authorize(&local(), &inside, FsAccess::Read)
            .await
            .is_allowed());
        assert_eq!(
            tokio::fs::read(&inside).await.unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
    }

    // ---------------------------------------------------------------- //
    // Role resolution and grant assembly
    // ---------------------------------------------------------------- //

    #[test]
    fn local_owner_resolver_treats_a_loopback_connection_as_the_machine_owner() {
        let shares: HashMap<&str, Role> = [("u-share", Role::Observer)].into_iter().collect();
        let resolve = local_owner_role_resolver(move |user| shares.get(user).copied());
        assert_eq!(resolve(&FsRequester::local("conn-1")), Some(Role::Owner));
    }

    #[test]
    fn local_owner_resolver_gives_a_relay_principal_exactly_its_share_role() {
        let shares: HashMap<&str, Role> = [("u-share", Role::Observer)].into_iter().collect();
        let resolve = local_owner_role_resolver(move |user| shares.get(user).copied());
        let sharer = FsRequester {
            connection_id: "relay:m1:u-share".into(),
            identity: Some(CallerIdentity {
                user_id: "u-share".into(),
                name: "S".into(),
            }),
        };
        assert_eq!(resolve(&sharer), Some(Role::Observer));
    }

    #[test]
    fn local_owner_resolver_gives_an_unknown_relay_principal_no_role() {
        let resolve = local_owner_role_resolver(|_| None);
        let stranger = FsRequester {
            connection_id: "relay:m1:u-x".into(),
            identity: Some(CallerIdentity {
                user_id: "u-x".into(),
                name: "X".into(),
            }),
        };
        assert_eq!(resolve(&stranger), None);
        // ...and a relay connection with no identity at all likewise.
        assert_eq!(resolve(&FsRequester::local("relay:m1")), None);
    }

    #[test]
    fn fs_root_sources_collects_every_kind_in_order() {
        let roots = FsRootSources::new()
            .projects(|| vec![RootSource::new("p1", "/a")])
            .worktrees(|| vec![RootSource::new("w1", "/b")])
            .checkouts(|| vec![RootSource::new("c1", "/c")])
            .sessions(|| vec![RootSource::new("s1", "/d")])
            .build();
        let got: Vec<(FsRootKind, String)> = roots().into_iter().map(|g| (g.kind, g.id)).collect();
        assert_eq!(
            got,
            vec![
                (FsRootKind::Project, "p1".to_string()),
                (FsRootKind::Worktree, "w1".to_string()),
                (FsRootKind::Checkout, "c1".to_string()),
                (FsRootKind::Session, "s1".to_string()),
            ]
        );
    }

    #[test]
    fn fs_root_sources_dedupes_a_session_cwd_that_is_already_its_projects_root() {
        let roots = FsRootSources::new()
            .projects(|| vec![RootSource::new("p1", "/a")])
            .sessions(|| vec![RootSource::new("s1", "/a/")])
            .build();
        let got = roots();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, FsRootKind::Project);
    }

    #[test]
    fn fs_root_sources_is_re_read_per_call() {
        let projects: Arc<Mutex<Vec<RootSource>>> = Arc::new(Mutex::new(Vec::new()));
        let handle = projects.clone();
        let roots = FsRootSources::new()
            .projects(move || handle.lock().unwrap().clone())
            .build();
        assert!(roots().is_empty());
        projects.lock().unwrap().push(RootSource::new("p1", "/a"));
        assert_eq!(roots().len(), 1);
    }

    #[test]
    fn fs_root_sources_drops_an_empty_path() {
        let roots = FsRootSources::new()
            .projects(|| vec![RootSource::new("p1", "")])
            .build();
        assert!(roots().is_empty());
    }
}
