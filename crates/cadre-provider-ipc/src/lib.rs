//! The protocol between `cadred` and a supervised **agent-provider worker**, and the SDK a worker
//! serves it with.
//!
//! A provider worker is a native executable shipped inside a provider package. The daemon never
//! loads third-party code into its own process: it spawns the worker and talks to it over the
//! worker's private stdin/stdout with versioned, length-prefixed JSON-RPC 2.0. stdout carries
//! protocol frames only; stderr carries logs.
//!
//! - [`frame`] — `u32 BE length | JSON`, bounded before allocation.
//! - [`rpc`] — JSON-RPC envelopes, classified by key presence.
//! - [`protocol`] — methods, parameters, results, capabilities, the event notification.
//! - [`sdk`] — implement [`sdk::Driver`] and call [`sdk::serve`].
//!
//! The daemon half (spawning, handshake checks, deadlines, crash handling, executable pinning) is
//! `cadre-provider-host`. See this crate's README for the protocol in one page.

pub mod frame;
pub mod protocol;
pub mod rpc;
pub mod sdk;

pub use protocol::PROTOCOL_VERSION;
