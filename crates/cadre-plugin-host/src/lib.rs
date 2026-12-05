//! CADRE's Cordis-inspired microkernel plugin runtime.
//!
//! Combines:
//! - [`scope::PluginScope`] — temporal composability with strict LIFO disposer unwinding.
//! - [`graph::ServiceGraph`] — spatial `provides` / `inject` dependency graph with reactive
//!   suspension and recovery.
//! - [`pin::NativeExecutablePin`] — canonical package containment and SHA-256 verification.
//! - [`bus::ServiceBus`] — middleware pipeline mediating all client->plugin, plugin->kernel, and
//!   plugin->plugin calls.
//! - [`worker::NativePluginWorker`] — supervised out-of-process native binary host over IPC v2.
//! - [`kernel_services`] — built-in `cadre.fs`, `cadre.kv`, and `cadre.tools` services.
//! - [`profile`] — declarative `cadre.profile.toml` + patch overlay composition.

pub mod bus;
pub mod graph;
pub mod kernel_services;
pub mod pin;
pub mod profile;
pub mod scope;
pub mod worker;

pub use bus::{
    BusCall, BusChunk, BusError, BusResponse, ChunkSink, HookHandler, ServiceBus, ServiceHandler,
    ServiceMethodPolicy,
};
pub use cadre_plugin_ipc::v2::CallerContext;
pub use graph::{
    GraphEvaluation, PluginNodeSpec, PluginNodeStatus, ProviderLookup, ServiceGraph,
    ServiceInjection, ServiceProvision,
};
pub use kernel_services::{DynamicToolEntry, KernelFsService, KernelKvService, KernelToolsService};
pub use pin::{normalize_native_entry, NativeExecutablePin, PinError};
pub use profile::{BuiltinProfile, ProfileError, ProfilePatch, ResolvedProfile};
pub use scope::PluginScope;
pub use worker::{NativePluginWorker, NativeWorkerConfig, WorkerError};
