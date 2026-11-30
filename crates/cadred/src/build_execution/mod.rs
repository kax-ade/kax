//! Real coordinated execution over durable custody and attributed native worktree sessions.
//! Configured check evidence is distinct from gameplay, judge scores and a guarded landing.
#[cfg(unix)]
mod checks;
mod engine;
#[cfg(target_os = "macos")]
pub(crate) mod funding;
mod git_actions;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
// Vision execution requires the native Mac capture producer.
mod judge;
#[cfg(target_os = "macos")]
mod landing_repair;
mod model;
mod native;
#[cfg(any(target_os = "macos", test))]
mod proof_join;
#[cfg(target_os = "macos")]
mod proofs;
mod report;
pub mod router;
mod scheduler;
mod store;
pub use model::{Check, Request};

#[cfg(test)]
mod tests;
