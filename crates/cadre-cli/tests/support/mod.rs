//! What more than one of this crate's integration tests needs. A directory, not a top-level file,
//! so Cargo does not build it as a test target of its own.

/// The workspace's port allocator, shared with the unit tests in `src/` and with other crates.
pub use cadre_test_ports::free_port;
