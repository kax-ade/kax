//! Static web preview substrate. This module is deliberately not registered as a
//! service yet: callers must first pin and authorize an open workspace directory
//! for a local owner and bind the lifetime
//! to that connection, plugin generation, context and native surface.
//!
//! A preview serves an immutable, bounded capture, never the live workspace. It
//! runs no project hooks or build commands. Changes require a new capture and a
//! deliberate reload. The HTTP origin is not a browser sandbox; its consumer must
//! isolate game content from Cadre's commands and deny external navigation.

mod server;
mod snapshot;

pub use server::StaticPreview;
pub use snapshot::{Capture, CaptureInfo};
