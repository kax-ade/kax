//! `packages/adapter/src/testing/` — the shipped test doubles.
//!
//! In `src/` rather than behind `#[cfg(test)]`, for the reason `kax_daemon::testing` gives and
//! for one more that is specific to this crate: the whole point of [`fake::FakeAdapter`] is to be
//! reachable from **outside the daemon process**, and a double compiled only under `cfg(test)`
//! could not be registered by a running `kaxd` at all.
//!
//! Being compiled into every build is exactly why the *registration* is gated rather than the
//! code — see [`fake`]'s header, and [`kaxd`'s `create_adapter_registry`] for where the gate
//! actually lives.
//!
//! [`kaxd`'s `create_adapter_registry`]: https://docs.rs/kaxd

pub mod fake;

pub use fake::{FakeAdapter, FakeAdapterConfig, FakeObservation, FakePtyConfig, FAKE_ADAPTER_ENV};
