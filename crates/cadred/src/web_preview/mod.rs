//! Frozen web previews. Callers pin and authorize an open workspace directory
//! for a local owner. The optional plugin's router binds that lifetime to the
//! connection, plugin generation, context and a separate native transport.
//!
//! A preview serves an immutable, bounded capture, never the live workspace. It
//! runs no project hooks while serving. Explicit, separately approved package
//! builds run before capture. Changes require a new capture and a
//! deliberate reload. The HTTP origin is not a browser sandbox; its consumer must
//! isolate game content from Cadre's commands and deny external navigation.

pub(crate) mod hidden_playtest;
mod package_build;
pub mod router;
mod server;
mod snapshot;
mod values;
mod values_file;

pub use router::{Router, PLUGIN_ID};
pub use server::StaticPreview;
pub use snapshot::{Capture, CaptureInfo, SourceWatch};
