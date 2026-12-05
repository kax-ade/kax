//! Kernel [`ServiceBus`] and ordered middleware pipeline.
//!
//! All calls — client -> plugin, plugin -> kernel service, and plugin -> plugin — flow through
//! [`ServiceBus::dispatch`]:
//! 1. **Inject Gate:** When `caller_plugin` is `Some(id)`, the bus verifies that `id` was granted
//!    access to `service` by the [`crate::graph::ServiceGraph`] (Cordis `inject` enforcement).
//! 2. **Target Resolution:** Looks up the active handler for `service` (kernel primitive or
//!    registered plugin service).
//! 3. **Method & Access Gate:** For plugin services declaring a method allowlist, checks method
//!    existence and `can_write` permission.
//! 4. **Before-Hooks (`service.before`):** Runs registered hook interceptors in priority order; a
//!    hook may `Continue`, `Modify` the params, or `Block` the call.
//! 5. **Secret Scoping:** Drops `secret` unless the target method explicitly opted into secrets.
//! 6. **Dispatch & Streaming:** Invokes the target handler, forwarding optional `ServiceChunk`s.
//! 7. **After-Hooks (`service.after`):** Notifies after-hooks with the result payload.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_plugin_ipc::v2::{CallerContext, HookDecision};
use serde_json::Value;

use crate::scope::PluginScope;

/// Streaming chunk emitted by a handler while a [`BusCall`] is in flight.
#[derive(Clone, Debug)]
pub struct BusChunk {
    pub seq: u64,
    pub meta: Value,
    pub blob: Vec<u8>,
}

/// Optional callback invoked for each streamed chunk.
pub type ChunkSink = Arc<dyn Fn(BusChunk) + Send + Sync>;

/// One service invocation entering the [`ServiceBus`].
#[derive(Clone)]
pub struct BusCall {
    pub service: String,
    pub method: String,
    pub workspace: String,
    pub can_write: bool,
    pub params: Value,
    pub blob: Vec<u8>,
    pub secret: Option<String>,
    /// `Some(plugin_id)` for plugin-initiated calls (`HostCall`); `None` for client/kernel calls.
    pub caller_plugin: Option<String>,
    /// Kernel-authenticated caller metadata (session, connection, role, relay flag, settings).
    pub caller: CallerContext,
    /// Optional streaming chunk receiver for callers that handle incremental chunks.
    pub chunk_sink: Option<ChunkSink>,
}

impl Default for BusCall {
    fn default() -> Self {
        Self {
            service: String::new(),
            method: String::new(),
            workspace: String::new(),
            can_write: false,
            params: Value::Null,
            blob: Vec::new(),
            secret: None,
            caller_plugin: None,
            caller: CallerContext::default(),
            chunk_sink: None,
        }
    }
}

impl std::fmt::Debug for BusCall {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BusCall")
            .field("service", &self.service)
            .field("method", &self.method)
            .field("workspace", &self.workspace)
            .field("can_write", &self.can_write)
            .field("params", &self.params)
            .field("blob_len", &self.blob.len())
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .field("caller_plugin", &self.caller_plugin)
            .finish()
    }
}

/// Successful reply returned from a [`ServiceHandler`].
#[derive(Clone, Debug, Default)]
pub struct BusResponse {
    pub value: Value,
    pub blob: Vec<u8>,
}

impl BusResponse {
    #[must_use]
    pub fn json(value: Value) -> Self {
        Self {
            value,
            blob: Vec::new(),
        }
    }

    #[must_use]
    pub fn with_blob(value: Value, blob: Vec<u8>) -> Self {
        Self { value, blob }
    }
}

/// Structured error returned by the [`ServiceBus`] or a target service.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct BusError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl BusError {
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable: false,
        }
    }

    #[must_use]
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("FORBIDDEN", message)
    }

    #[must_use]
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new("SERVICE_UNAVAILABLE", message)
    }
}

/// Metadata describing one method's access and secret policy on a registered service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceMethodPolicy {
    pub write: bool,
    pub secrets: bool,
}

/// Target handler backing a service on the [`ServiceBus`].
#[async_trait]
pub trait ServiceHandler: Send + Sync + 'static {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError>;
}

/// Interceptor registered for `service.before` or `service.after` hooks.
#[async_trait]
pub trait HookHandler: Send + Sync + 'static {
    async fn invoke(
        &self,
        hook: &str,
        target_service: &str,
        target_method: &str,
        workspace: &str,
        can_write: bool,
        payload: Value,
    ) -> HookDecision;
}

/// Event listener registered on a topic.
pub type EventListener = Arc<dyn Fn(&str, &str, &Value) + Send + Sync>;

struct RegisteredService {
    owner_plugin: String,
    handler: Arc<dyn ServiceHandler>,
    /// `None` means kernel/unrestricted method map; `Some` enforces strict allowlist & access.
    methods: Option<HashMap<String, ServiceMethodPolicy>>,
}

struct RegisteredHook {
    id: u64,
    owner_plugin: String,
    hook: String,
    handler: Arc<dyn HookHandler>,
}

struct RegisteredEventSub {
    id: u64,
    topic: String,
    listener: EventListener,
}

#[derive(Default)]
struct BusState {
    services: BTreeMap<String, RegisteredService>,
    /// Per-plugin set of services authorized via `inject` (`caller_plugin_id -> {service_ids}`).
    grants: HashMap<String, HashSet<String>>,
    hooks: Vec<RegisteredHook>,
    event_subs: Vec<RegisteredEventSub>,
    next_id: u64,
}

/// Shared kernel Service Bus mediating every service call, hook, and pub/sub event.
#[derive(Clone, Default)]
pub struct ServiceBus {
    state: Arc<Mutex<BusState>>,
}

impl ServiceBus {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a built-in kernel service (permanent, no method allowlist restriction).
    pub fn register_kernel_service(
        &self,
        service: impl Into<String>,
        handler: Arc<dyn ServiceHandler>,
    ) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        st.services.insert(
            service.into(),
            RegisteredService {
                owner_plugin: "cadre.kernel".to_owned(),
                handler,
                methods: None,
            },
        );
    }

    /// Register a plugin-owned service tied to `scope`: automatically unregistered on LIFO dispose.
    ///
    /// Refuses collisions when another owner (including `cadre.kernel`) already holds `service` so
    /// a conflicting or hostile plugin can never hijack an active provider.
    ///
    /// # Errors
    ///
    /// Returns [`BusError`] with code `FORBIDDEN` if another owner already provides `service`.
    pub fn register_plugin_service(
        &self,
        scope: &PluginScope,
        service: impl Into<String>,
        handler: Arc<dyn ServiceHandler>,
        methods: Option<HashMap<String, ServiceMethodPolicy>>,
    ) -> Result<(), BusError> {
        let service_name = service.into();
        let owner = scope.plugin_id().to_owned();
        {
            let mut st = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(existing) = st.services.get(&service_name) {
                if existing.owner_plugin != owner {
                    return Err(BusError::forbidden(format!(
                        "service `{service_name}` is already provided by `{}`",
                        existing.owner_plugin
                    )));
                }
            }
            st.services.insert(
                service_name.clone(),
                RegisteredService {
                    owner_plugin: owner.clone(),
                    handler,
                    methods,
                },
            );
        }
        let state = Arc::clone(&self.state);
        scope.on_dispose(move || {
            let mut st = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if st
                .services
                .get(&service_name)
                .is_some_and(|s| s.owner_plugin == owner)
            {
                st.services.remove(&service_name);
            }
        });
        Ok(())
    }

    /// Grant `scope.plugin_id()` access to call `services` through the bus (enforcing Cordis
    /// `inject`). Grants are cleared automatically when `scope` disposes.
    pub fn set_plugin_grants(&self, scope: &PluginScope, services: HashSet<String>) {
        let plugin_id = scope.plugin_id().to_owned();
        {
            let mut st = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.grants.insert(plugin_id.clone(), services);
        }
        let state = Arc::clone(&self.state);
        scope.on_dispose(move || {
            state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .grants
                .remove(&plugin_id);
        });
    }

    /// Register a middleware hook (`service.before`, `service.after`, ...) bound to `scope`.
    pub fn register_hook(
        &self,
        scope: &PluginScope,
        hook: impl Into<String>,
        handler: Arc<dyn HookHandler>,
    ) {
        let id = {
            let mut st = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.next_id += 1;
            let id = st.next_id;
            st.hooks.push(RegisteredHook {
                id,
                owner_plugin: scope.plugin_id().to_owned(),
                hook: hook.into(),
                handler,
            });
            id
        };
        let state = Arc::clone(&self.state);
        scope.on_dispose(move || {
            state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .hooks
                .retain(|h| h.id != id);
        });
    }

    /// Subscribe to a Service Bus topic (`"*"` matches all topics), automatically unsubscribed when
    /// `scope` disposes.
    pub fn subscribe_event(
        &self,
        scope: &PluginScope,
        topic: impl Into<String>,
        listener: EventListener,
    ) {
        let id = {
            let mut st = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.next_id += 1;
            let id = st.next_id;
            st.event_subs.push(RegisteredEventSub {
                id,
                topic: topic.into(),
                listener,
            });
            id
        };
        let state = Arc::clone(&self.state);
        scope.on_dispose(move || {
            state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .event_subs
                .retain(|s| s.id != id);
        });
    }

    /// Register a permanent kernel-owned event listener on `topic` (for daemon-wide bridges such
    /// as `client.event` -> `DaemonEvent::PluginEvent` broadcasting).
    pub fn subscribe_kernel_event(&self, topic: impl Into<String>, listener: EventListener) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        st.next_id += 1;
        let id = st.next_id;
        st.event_subs.push(RegisteredEventSub {
            id,
            topic: topic.into(),
            listener,
        });
    }

    /// Publish an event to all matching subscribers.
    pub fn publish_event(&self, topic: &str, source_plugin: &str, payload: &Value) {
        let listeners: Vec<EventListener> = {
            let st = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            st.event_subs
                .iter()
                .filter(|s| s.topic == "*" || s.topic == topic)
                .map(|s| Arc::clone(&s.listener))
                .collect()
        };
        for listener in listeners {
            listener(topic, source_plugin, payload);
        }
    }

    /// List all currently registered service names on the bus.
    #[must_use]
    pub fn registered_services(&self) -> Vec<String> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .services
            .keys()
            .cloned()
            .collect()
    }

    /// Dispatch one [`BusCall`] through the middleware pipeline.
    ///
    /// # Errors
    ///
    /// Fails if `inject` authorization, method/write checks, a `service.before` hook, or the
    /// target handler rejects the call.
    pub async fn dispatch(&self, mut call: BusCall) -> Result<BusResponse, BusError> {
        // 1. Inject gate + target resolution + method policy check under lock.
        let (handler, before_hooks, after_hooks) = {
            let st = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);

            if let Some(caller) = &call.caller_plugin {
                let allowed = st
                    .grants
                    .get(caller)
                    .is_some_and(|set| set.contains(&call.service));
                if !allowed {
                    return Err(BusError::forbidden(format!(
                        "plugin `{caller}` cannot call service `{}` without declaring it in `inject`",
                        call.service
                    )));
                }
            }

            let target = st.services.get(&call.service).ok_or_else(|| {
                BusError::unavailable(format!(
                    "no active provider on the Service Bus serves `{}`",
                    call.service
                ))
            })?;

            if let Some(methods) = &target.methods {
                let policy = methods.get(&call.method).ok_or_else(|| {
                    BusError::new(
                        "UNKNOWN_METHOD",
                        format!(
                            "service `{}` does not admit method `{}`",
                            call.service, call.method
                        ),
                    )
                })?;
                if policy.write && !call.can_write {
                    return Err(BusError::forbidden(format!(
                        "method `{}` on `{}` requires write access",
                        call.method, call.service
                    )));
                }
                if !policy.secrets {
                    call.secret = None;
                }
            }

            let target_owner = target.owner_plugin.clone();
            // Do not invoke a plugin's own hooks on calls into itself to avoid re-entrancy loops.
            let before: Vec<Arc<dyn HookHandler>> = st
                .hooks
                .iter()
                .filter(|h| h.hook == "service.before" && h.owner_plugin != target_owner)
                .map(|h| Arc::clone(&h.handler))
                .collect();
            let after: Vec<Arc<dyn HookHandler>> = st
                .hooks
                .iter()
                .filter(|h| h.hook == "service.after" && h.owner_plugin != target_owner)
                .map(|h| Arc::clone(&h.handler))
                .collect();
            (Arc::clone(&target.handler), before, after)
        };

        // 2. Run `service.before` middleware interceptors.
        for hook in before_hooks {
            match hook
                .invoke(
                    "service.before",
                    &call.service,
                    &call.method,
                    &call.workspace,
                    call.can_write,
                    call.params.clone(),
                )
                .await
            {
                HookDecision::Continue => {}
                HookDecision::Modify { payload } => {
                    call.params = payload;
                }
                HookDecision::Block { code, message } => {
                    return Err(BusError::new(code, message));
                }
            }
        }

        // 3. Dispatch to target service handler.
        let service_name = call.service.clone();
        let method_name = call.method.clone();
        let workspace = call.workspace.clone();
        let can_write = call.can_write;
        let response = handler.handle(call).await?;

        // 4. Notify `service.after` interceptors (advisory / observational).
        for hook in after_hooks {
            let _ = hook
                .invoke(
                    "service.after",
                    &service_name,
                    &method_name,
                    &workspace,
                    can_write,
                    response.value.clone(),
                )
                .await;
        }

        Ok(response)
    }
}
