//! Where the Node host script and its Node are found.
//!
//! # Two lookups, and they are deliberately different in kind
//!
//! **The script** ships with CADRE, so this module looks for it the way
//! [`crate::plugins::packages`] looks for `plugins/`: an explicit `CADRE_CLAUDE_HOST` wins, then
//! the resources beside the running executable, then the checkout. A daemon started from a terminal
//! and one started by the desktop app have different working directories and different neighbours,
//! and both must find the same file.
//!
//! **Node** does not ship — that is the owner's decision, and `cadred::node_runtime` is the store
//! that resolves, probes and can download one. This module provides only the *fallback* used when
//! no store is attached (a unit test, a registry built without a daemon), which is a `PATH` walk
//! with the `CADRE_PLUGIN_NODE` override honoured. The daemon injects the real resolver; see
//! `cadred::adapters::create_adapter_registry_with`.

use std::path::{Path, PathBuf};

use crate::path_search::{find_executable_on_path, PathSearchDeps, SpawnVia};

/// An explicit answer, and it is not second-guessed. The desktop app sets this to the host it
/// installed, the way it sets `CADRE_PLUGIN_ROOT` for the plugin bundles.
pub const HOST_ENV: &str = "CADRE_CLAUDE_HOST";

/// The Node override the plugin supervisor already honours, reused so a developer configures Node
/// once for the whole repository rather than once per subsystem.
pub const NODE_ENV: &str = "CADRE_PLUGIN_NODE";

/// The script's path relative to a package root: the checkout, or a bundled resources directory.
const RELATIVE: &str = "packages/claude-host/src/host.mjs";

/// Where the host script is, or `None` when it cannot be found.
///
/// `None` rather than a guessed path: a driver pointed at a file that does not exist would spawn a
/// Node that exits immediately, and the refusal the reader sees would be about the *session* rather
/// than about the missing asset.
#[must_use]
pub fn discover(
    explicit: Option<&Path>,
    exe: &Path,
    cwd: &Path,
) -> Option<PathBuf> {
    if let Some(root) = explicit {
        // An explicit answer may name either the script or a directory holding it, because the two
        // are equally natural things to set and asking a person to know which is a needless trap.
        if root.is_file() {
            return Some(root.to_path_buf());
        }
        let candidate = root.join(RELATIVE);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(bin) = exe.parent() {
        // The Tauri bundle, both layouts, beside `plugins/`.
        roots.push(bin.join("../Resources"));
        roots.push(bin.to_path_buf());
        // `crates/target/<profile>/cadre` → the checkout root.
        if let Some(up) = bin.parent().and_then(Path::parent).and_then(Path::parent) {
            roots.push(up.to_path_buf());
        }
    }
    roots.push(cwd.to_path_buf());
    for root in roots {
        let candidate = root.join(RELATIVE);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// [`discover`] against this process's own environment — the shape a caller wants.
#[must_use]
pub fn discover_host() -> Option<PathBuf> {
    let explicit = std::env::var_os(HOST_ENV).map(PathBuf::from);
    discover(
        explicit.as_deref(),
        &std::env::current_exe().unwrap_or_default(),
        &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    )
}

/// The fallback Node resolver: `CADRE_PLUGIN_NODE`, else a `PATH` walk.
///
/// **A refusal names what to do**, because "no Node" is a new requirement of this driver and the
/// person meeting it is looking at a Claude session that will not start. The daemon replaces this
/// with `node_runtime`'s resolver, which also knows about a configured or downloaded Node — this
/// one exists so a registry can be built without a daemon at all.
#[must_use]
pub fn fallback_node_resolver() -> super::NodeResolver {
    std::sync::Arc::new(|| {
        if let Some(over) = std::env::var_os(NODE_ENV) {
            let path = PathBuf::from(over);
            if path.is_file() {
                return Ok(path);
            }
            return Err(format!(
                "{NODE_ENV} names {}, which is not a file",
                path.display()
            ));
        }
        find_executable_on_path("node", &PathSearchDeps::host(), SpawnVia::StdProcess)
            .map(PathBuf::from)
            .ok_or_else(|| {
                "no Node.js was found on PATH. The Claude host needs one; install Node 22 or \
                 newer, or point CADRE at one in Settings."
                    .to_string()
            })
    })
}
