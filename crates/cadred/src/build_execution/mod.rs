//! Real coordinated execution over durable custody and attributed native worktree sessions.
//! Configured check evidence is distinct from gameplay, judge scores and a guarded landing.
#[cfg(unix)]
mod checks;
mod engine;
pub(crate) mod funding;
mod git_actions;
mod landing_repair;
mod model;
mod native;
mod report;
pub mod router;
mod scheduler;
mod store;
pub use model::{Check, Request};

#[cfg(test)]
mod tests;
