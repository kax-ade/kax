//! Process-wide `claude` CLI availability probe, keyed by spawn method.

use super::executable::resolve_claude_executable;
use crate::availability::AvailabilityProbe;
use crate::path_search::{PathSearchDeps, SpawnVia};

/// The process-wide `claude` probe for one **spawn method**.
///
/// One probe per (executable, spawn method) rather than per executable: availability is a property
/// of the program *and* of how the asking adapter would start it, and those two answers genuinely
/// differ — see [`SpawnVia`] for the measurement.
#[must_use]
pub fn claude_availability(via: SpawnVia) -> &'static AvailabilityProbe {
    static STD_PROCESS: std::sync::OnceLock<AvailabilityProbe> = std::sync::OnceLock::new();
    static PORTABLE_PTY: std::sync::OnceLock<AvailabilityProbe> = std::sync::OnceLock::new();
    static NODE_CHILD_PROCESS: std::sync::OnceLock<AvailabilityProbe> = std::sync::OnceLock::new();
    let cell = match via {
        SpawnVia::StdProcess => &STD_PROCESS,
        SpawnVia::PortablePty => &PORTABLE_PTY,
        SpawnVia::NodeChildProcess => &NODE_CHILD_PROCESS,
    };
    cell.get_or_init(|| {
        AvailabilityProbe::new(move || resolve_claude_executable(&PathSearchDeps::host(), via))
    })
}
