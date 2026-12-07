//! Root-scoped, role-checked filesystem access for `cadred` — the Rust port of
//! `packages/daemon/src/fs/`.
//!
//! # What is actually load-bearing here
//!
//! Two files, and only one of them is a security boundary. [`manager`] answers `fs.*` commands;
//! [`authorizer`] decides which paths a remote party may read or write, and everything else exists
//! to keep that decision honest. If you read one module, read that one — its header states the
//! three rules, and its tests are the specification.
//!
//! A port is where a path-authorization boundary breaks, because the two languages disagree about
//! what a path *is*. This one was written against measurements rather than folklore
//! (`examples/winpath-probe.rs`, re-runnable), and [`paths`] records every place Rust's
//! `std::path`/`std::fs` and Node's `path`/`fs` gave different answers on this machine, along with
//! which behaviour was chosen and why.
//!
//! # Shape
//!
//! ```no_run
//! use std::sync::Arc;
//! use cadre_fs::{FsAuthorizer, FsManager, FsRootGrant, FsRootKind};
//! use cadre_protocol::generated::Role;
//!
//! let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, r"C:\src\project")];
//! let authorizer = FsAuthorizer::new(
//!     Arc::new(move || grants.clone()),
//!     // No default: a role resolver omitted would be a policy decided by omission.
//!     Arc::new(|_| Some(Role::Owner)),
//! );
//! let fs = FsManager::builder().authorizer(Arc::new(authorizer)).build();
//! ```
//!
//! # What is not ported
//!
//! `packages/daemon/src/fs/` has no `index.ts` — the two modules are imported directly — so there
//! is no barrel to reproduce. [`requests`] is `packages/daemon/src/requests.ts`, which lives one
//! directory up; it is here because [`FsManager`] cannot run without it and there is no
//! `cadre-daemon` crate yet.
//!
//! [`reply::ReplyContext`] stands in for `@cadre/transport`'s interface of the same name. The
//! transport crate implements it when it exists; inverting that dependency would drag a socket
//! into a crate whose tests need none.

pub mod authorizer;
pub mod error;
pub mod manager;
pub mod paths;
pub mod reply;
pub mod requests;

pub use authorizer::{
    can_write, file_identity_of, is_relay_connection, local_owner_role_resolver, CallerIdentity,
    FileIdentity, FsAccess, FsAuthorizer, FsDecision, FsFileGrant, FsFileGrantsSource,
    FsProtectedRoot, FsRequester, FsRoleResolver, FsRootGrant, FsRootKind, FsRootSources,
    FsRootsSource, HostPathProbe, PathProbe, RootSource, EVIDENCE_FILE_ROOT_ID,
};
pub use error::{denial, errno, flatten, fs_denial, fs_error_from, FsDenialReason};
pub use manager::{
    DriveProbe, FsCommand, FsManager, FsManagerBuilder, FS_READ_CHUNK, FS_WRITE_CHUNK,
};
pub use paths::{is_under_root, normalize_path, Flavor, PathKind};
pub use reply::{requester_of, BinaryFrame, ReplyContext};
pub use requests::{RequestHandle, RequestRegistry};
