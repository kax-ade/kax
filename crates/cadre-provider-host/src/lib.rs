//! The daemon half of a supervised agent-provider worker.
//!
//! - [`process`] — spawn, pin, handshake, deadlines, the single stdout reader, failure handling.
//! - [`adapter`] — [`adapter::WorkerAdapter`], the worker as a `cadre_adapter::AgentAdapter`:
//!   turn tracking, no replay after a crash, explicit `resume` recovery, pin checks.
//! - [`pin`] — executable path + sha256.
//! - [`config`] — the environment variables that register a worker in `cadred`.
//!
//! The wire itself, and the SDK a worker is written with, are `cadre-provider-ipc`. The binary
//! `cadre-echo-worker` in this package is the test double and the SDK's worked example.

pub mod adapter;
pub mod config;
pub mod pin;
pub mod process;

pub use adapter::{NodeExecutableResolver, WorkerAdapter, WorkerExecutableResolver};
pub use pin::WorkerPin;
pub use process::{
    worker_failure_message, Limits, WorkerEnvPolicy, WorkerSpec, WORKER_FAILURE_KEY,
};
