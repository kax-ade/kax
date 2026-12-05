//! Spatial composability: [`ServiceGraph`] (Cordis `provide` / `inject` dependency graph).
//!
//! Tracks built-in kernel services (`cadre.fs`, `cadre.kv`, `cadre.tools`, ...) and plugin
//! capability declarations (`provides`, `inject`), computing:
//! - Deterministic topological activation order
//! - Cycle detection across `inject` edges
//! - Reactive [`PluginRuntimeLifecycle`] states (`disabled`, `pending`, `starting`, `active`,
//!   `suspended`, `failed`) with automatic cascading suspension when a required service provider
//!   stops or fails, and automatic recovery when it returns.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use cadre_protocol::generated::PluginRuntimeLifecycle;

/// One capability provided by the kernel or a plugin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceProvision {
    pub service: String,
    pub version: semver::Version,
}

/// One capability required (injected) by a plugin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceInjection {
    pub service: String,
    pub version_req: String,
    pub optional: bool,
}

/// Static graph registration for one plugin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginNodeSpec {
    pub plugin_id: String,
    pub enabled: bool,
    pub provides: Vec<ServiceProvision>,
    pub inject: Vec<ServiceInjection>,
}

/// Runtime status computed for one plugin node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginNodeStatus {
    pub state: PluginRuntimeLifecycle,
    pub reasons: Vec<String>,
    /// Services this plugin is currently authorized to call on the Service Bus.
    pub resolved_services: BTreeSet<String>,
}

/// Reactive capability graph across kernel services and installed plugins.
#[derive(Clone, Debug, Default)]
pub struct ServiceGraph {
    /// Built-in kernel services always present (`service -> version`).
    kernel_services: BTreeMap<String, semver::Version>,
    /// Registered plugin nodes keyed by `plugin_id`.
    nodes: BTreeMap<String, PluginNodeSpec>,
    /// Plugins explicitly marked `Failed` by runtime supervision (`plugin_id -> error`).
    failed: BTreeMap<String, String>,
    /// Plugins currently running (`Starting` or `Active`).
    active: BTreeSet<String>,
}

impl ServiceGraph {
    /// Create a graph pre-seeded with the built-in kernel services (`v1.0.0`).
    #[must_use]
    pub fn with_default_kernel_services() -> Self {
        let mut graph = Self::default();
        let v1 = semver::Version::new(1, 0, 0);
        for name in [
            "cadre.fs",
            "cadre.kv",
            "cadre.http",
            "cadre.shell",
            "cadre.session",
            "cadre.sessions",
            "cadre.history",
            "cadre.peer",
            "cadre.credentials",
            "cadre.settings",
            "cadre.runtime",
            "cadre.authz",
            "cadre.inference",
            "cadre.tools",
        ] {
            graph.register_kernel_service(name, v1.clone());
        }
        graph
    }

    /// Register a kernel-provided service.
    pub fn register_kernel_service(
        &mut self,
        service: impl Into<String>,
        version: semver::Version,
    ) {
        self.kernel_services.insert(service.into(), version);
    }

    /// Insert or replace a plugin node's declaration.
    pub fn upsert_plugin(&mut self, spec: PluginNodeSpec) {
        self.nodes.insert(spec.plugin_id.clone(), spec);
    }

    /// Remove a plugin node and clear its runtime state.
    pub fn remove_plugin(&mut self, plugin_id: &str) {
        self.nodes.remove(plugin_id);
        self.active.remove(plugin_id);
        self.failed.remove(plugin_id);
    }

    /// Toggle whether `plugin_id` is enabled. Disabling clears active/failed state.
    pub fn set_enabled(&mut self, plugin_id: &str, enabled: bool) {
        if let Some(node) = self.nodes.get_mut(plugin_id) {
            node.enabled = enabled;
        }
        if !enabled {
            self.active.remove(plugin_id);
            self.failed.remove(plugin_id);
        }
    }

    /// Mark a plugin as `Active` (started and healthy).
    pub fn mark_active(&mut self, plugin_id: &str) {
        self.failed.remove(plugin_id);
        self.active.insert(plugin_id.to_owned());
    }

    /// Mark a plugin as stopped/inactive (e.g. clean stop or suspension).
    pub fn mark_inactive(&mut self, plugin_id: &str) {
        self.active.remove(plugin_id);
    }

    /// Mark a plugin as `Failed` with an error reason (triggers cascading suspension of dependents).
    pub fn mark_failed(&mut self, plugin_id: &str, reason: impl Into<String>) {
        self.active.remove(plugin_id);
        self.failed.insert(plugin_id.to_owned(), reason.into());
    }

    /// Resolve which plugin (if any) currently provides `service` at a version matching `req`.
    #[must_use]
    pub fn resolve_provider(&self, service: &str, req: &semver::VersionReq) -> ProviderLookup {
        if let Some(ver) = self.kernel_services.get(service) {
            if matches_release(req, ver) {
                return ProviderLookup::Kernel;
            }
            return ProviderLookup::Incompatible {
                owner: "cadre.kernel".to_owned(),
                found: ver.clone(),
            };
        }
        let mut incompatible: Option<(String, semver::Version)> = None;
        let mut disabled_owner: Option<String> = None;
        for node in self.nodes.values() {
            for prov in &node.provides {
                if prov.service != service {
                    continue;
                }
                if !matches_release(req, &prov.version) {
                    incompatible = Some((node.plugin_id.clone(), prov.version.clone()));
                    continue;
                }
                if !node.enabled {
                    disabled_owner = Some(node.plugin_id.clone());
                    continue;
                }
                return ProviderLookup::Plugin(node.plugin_id.clone());
            }
        }
        if let Some(owner) = disabled_owner {
            ProviderLookup::Disabled { owner }
        } else if let Some((owner, found)) = incompatible {
            ProviderLookup::Incompatible { owner, found }
        } else {
            ProviderLookup::Missing
        }
    }

    /// Evaluate the entire graph, returning each plugin's reactive lifecycle status and the
    /// deterministic topological activation order for all runnable plugins.
    #[must_use]
    pub fn evaluate(&self) -> GraphEvaluation {
        let mut statuses: BTreeMap<String, PluginNodeStatus> = BTreeMap::new();
        let mut dep_edges: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        // Pass 1: direct service resolution for every plugin.
        for (id, node) in &self.nodes {
            if !node.enabled {
                statuses.insert(
                    id.clone(),
                    PluginNodeStatus {
                        state: PluginRuntimeLifecycle::Disabled,
                        reasons: Vec::new(),
                        resolved_services: BTreeSet::new(),
                    },
                );
                continue;
            }
            if let Some(err) = self.failed.get(id) {
                statuses.insert(
                    id.clone(),
                    PluginNodeStatus {
                        state: PluginRuntimeLifecycle::Failed,
                        reasons: vec![err.clone()],
                        resolved_services: BTreeSet::new(),
                    },
                );
                continue;
            }

            let mut reasons = Vec::new();
            let mut resolved = BTreeSet::new();
            let mut plugin_deps = BTreeSet::new();
            for inj in &node.inject {
                let Ok(req) = semver::VersionReq::parse(&inj.version_req) else {
                    if !inj.optional {
                        reasons.push(format!(
                            "Injects {} with invalid version range {:?}.",
                            inj.service, inj.version_req
                        ));
                    }
                    continue;
                };
                match self.resolve_provider(&inj.service, &req) {
                    ProviderLookup::Kernel => {
                        resolved.insert(inj.service.clone());
                    }
                    ProviderLookup::Plugin(provider_id) => {
                        if provider_id == *id {
                            if !inj.optional {
                                reasons.push(format!(
                                    "Plugin {id} injects its own service {}.",
                                    inj.service
                                ));
                            }
                        } else {
                            resolved.insert(inj.service.clone());
                            if !inj.optional {
                                plugin_deps.insert(provider_id);
                            }
                        }
                    }
                    ProviderLookup::Disabled { owner } => {
                        if !inj.optional {
                            reasons.push(format!(
                                "Needs service {} from {owner}, which is disabled.",
                                inj.service
                            ));
                        }
                    }
                    ProviderLookup::Incompatible { owner, found } => {
                        if !inj.optional {
                            reasons.push(format!(
                                "Needs service {} {}, but {owner} provides {found}.",
                                inj.service, inj.version_req
                            ));
                        }
                    }
                    ProviderLookup::Missing => {
                        if !inj.optional {
                            reasons.push(format!(
                                "Needs service {}, which no installed plugin provides.",
                                inj.service
                            ));
                        }
                    }
                }
            }

            let state = if reasons.is_empty() {
                if self.active.contains(id) {
                    PluginRuntimeLifecycle::Active
                } else {
                    PluginRuntimeLifecycle::Pending
                }
            } else if self.active.contains(id) {
                PluginRuntimeLifecycle::Suspended
            } else {
                PluginRuntimeLifecycle::Pending
            };
            dep_edges.insert(id.clone(), plugin_deps);
            statuses.insert(
                id.clone(),
                PluginNodeStatus {
                    state,
                    reasons,
                    resolved_services: resolved,
                },
            );
        }

        // Pass 2: cycle detection across required plugin edges.
        for cycle in find_cycles(&dep_edges) {
            let desc = format!("Service injection cycle: {}.", cycle.join(" -> "));
            for member in cycle {
                if let Some(st) = statuses.get_mut(&member) {
                    st.reasons.push(desc.clone());
                    st.state = if self.active.contains(&member) {
                        PluginRuntimeLifecycle::Suspended
                    } else {
                        PluginRuntimeLifecycle::Pending
                    };
                }
            }
        }

        // Pass 3: transitive propagation — if a required provider is Failed/Suspended/Pending with
        // unmet reasons, suspend/hold its dependents.
        loop {
            let mut changed = false;
            let snapshot: BTreeMap<String, (PluginRuntimeLifecycle, bool)> = statuses
                .iter()
                .map(|(k, v)| (k.clone(), (v.state, !v.reasons.is_empty())))
                .collect();
            for (id, deps) in &dep_edges {
                let Some(st) = statuses.get_mut(id) else {
                    continue;
                };
                if !st.reasons.is_empty() {
                    continue;
                }
                for dep in deps {
                    let Some((dep_state, dep_has_reasons)) = snapshot.get(dep) else {
                        continue;
                    };
                    if matches!(
                        dep_state,
                        PluginRuntimeLifecycle::Failed
                            | PluginRuntimeLifecycle::Suspended
                            | PluginRuntimeLifecycle::Disabled
                    ) || *dep_has_reasons
                    {
                        st.reasons
                            .push(format!("Waiting on required provider plugin {dep}."));
                        st.state = if self.active.contains(id) {
                            PluginRuntimeLifecycle::Suspended
                        } else {
                            PluginRuntimeLifecycle::Pending
                        };
                        changed = true;
                        break;
                    }
                }
            }
            if !changed {
                break;
            }
        }

        // Pass 4: topological activation order for all enabled, unblocked plugins (Kahn's algorithm).
        let runnable: BTreeSet<String> = statuses
            .iter()
            .filter(|(_, st)| {
                st.reasons.is_empty()
                    && matches!(
                        st.state,
                        PluginRuntimeLifecycle::Pending | PluginRuntimeLifecycle::Active
                    )
            })
            .map(|(id, _)| id.clone())
            .collect();
        let activation_order = topological_sort(&runnable, &dep_edges);

        // Plugins that are currently active in memory but must now be suspended because a
        // dependency disappeared or failed.
        let to_suspend: Vec<String> = statuses
            .iter()
            .filter(|(_, st)| st.state == PluginRuntimeLifecycle::Suspended)
            .map(|(id, _)| id.clone())
            .collect();

        GraphEvaluation {
            statuses,
            activation_order,
            to_suspend,
        }
    }
}

/// Resolution result for a single injected service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProviderLookup {
    Kernel,
    Plugin(String),
    Disabled {
        owner: String,
    },
    Incompatible {
        owner: String,
        found: semver::Version,
    },
    Missing,
}

/// Snapshot produced by [`ServiceGraph::evaluate`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphEvaluation {
    pub statuses: BTreeMap<String, PluginNodeStatus>,
    /// Dependency-first order in which runnable plugins should start.
    pub activation_order: Vec<String>,
    /// Currently active plugins whose required dependencies are no longer satisfied.
    pub to_suspend: Vec<String>,
}

fn matches_release(req: &semver::VersionReq, ver: &semver::Version) -> bool {
    req.matches(&semver::Version::new(ver.major, ver.minor, ver.patch))
}

fn topological_sort(
    nodes: &BTreeSet<String>,
    deps: &BTreeMap<String, BTreeSet<String>>,
) -> Vec<String> {
    let mut in_degree: BTreeMap<String, usize> = nodes.iter().map(|n| (n.clone(), 0)).collect();
    let mut dependents: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for node in nodes {
        if let Some(node_deps) = deps.get(node) {
            for dep in node_deps {
                if nodes.contains(dep) {
                    *in_degree.entry(node.clone()).or_default() += 1;
                    dependents
                        .entry(dep.clone())
                        .or_default()
                        .push(node.clone());
                }
            }
        }
    }
    let mut ready: VecDeque<String> = in_degree
        .iter()
        .filter(|(_, &deg)| deg == 0)
        .map(|(n, _)| n.clone())
        .collect();
    let mut order = Vec::with_capacity(nodes.len());
    while let Some(next) = ready.pop_front() {
        order.push(next.clone());
        if let Some(children) = dependents.get(&next) {
            for child in children {
                if let Some(deg) = in_degree.get_mut(child) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        ready.push_back(child.clone());
                    }
                }
            }
        }
    }
    order
}

fn find_cycles(edges: &BTreeMap<String, BTreeSet<String>>) -> Vec<Vec<String>> {
    // Simple deterministic DFS cycle finder on small plugin graphs.
    let mut visited = BTreeSet::new();
    let mut on_stack = BTreeSet::new();
    let mut stack = Vec::new();
    let mut cycles = Vec::new();

    fn dfs(
        node: &str,
        edges: &BTreeMap<String, BTreeSet<String>>,
        visited: &mut BTreeSet<String>,
        on_stack: &mut BTreeSet<String>,
        stack: &mut Vec<String>,
        cycles: &mut Vec<Vec<String>>,
    ) {
        visited.insert(node.to_owned());
        on_stack.insert(node.to_owned());
        stack.push(node.to_owned());
        if let Some(neighbors) = edges.get(node) {
            for next in neighbors {
                if !visited.contains(next) {
                    dfs(next, edges, visited, on_stack, stack, cycles);
                } else if on_stack.contains(next) {
                    if let Some(pos) = stack.iter().position(|n| n == next) {
                        cycles.push(stack[pos..].to_vec());
                    }
                }
            }
        }
        stack.pop();
        on_stack.remove(node);
    }

    for node in edges.keys() {
        if !visited.contains(node) {
            dfs(
                node,
                edges,
                &mut visited,
                &mut on_stack,
                &mut stack,
                &mut cycles,
            );
        }
    }
    cycles
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prov(service: &str, ver: &str) -> ServiceProvision {
        ServiceProvision {
            service: service.into(),
            version: semver::Version::parse(ver).unwrap(),
        }
    }

    fn inj(service: &str, req: &str) -> ServiceInjection {
        ServiceInjection {
            service: service.into(),
            version_req: req.into(),
            optional: false,
        }
    }

    #[test]
    fn orders_providers_before_consumers_and_suspends_on_provider_failure() {
        let mut graph = ServiceGraph::with_default_kernel_services();
        graph.upsert_plugin(PluginNodeSpec {
            plugin_id: "cadre.github".into(),
            enabled: true,
            provides: vec![],
            inject: vec![inj("cadre.vcs", "^1.0"), inj("cadre.http", "^1.0")],
        });
        graph.upsert_plugin(PluginNodeSpec {
            plugin_id: "cadre.git".into(),
            enabled: true,
            provides: vec![prov("cadre.vcs", "1.2.0")],
            inject: vec![inj("cadre.fs", "^1.0")],
        });

        let eval = graph.evaluate();
        assert_eq!(eval.activation_order, vec!["cadre.git", "cadre.github"]);
        assert!(eval.to_suspend.is_empty());

        // Mark both active, then fail `cadre.git` -> `cadre.github` must suspend reactively.
        graph.mark_active("cadre.git");
        graph.mark_active("cadre.github");
        graph.mark_failed("cadre.git", "worker exited");
        let after_crash = graph.evaluate();
        assert_eq!(
            after_crash.statuses["cadre.git"].state,
            PluginRuntimeLifecycle::Failed
        );
        assert_eq!(
            after_crash.statuses["cadre.github"].state,
            PluginRuntimeLifecycle::Suspended
        );
        assert_eq!(after_crash.to_suspend, vec!["cadre.github"]);

        // Once `cadre.git` recovers, `cadre.github` becomes runnable again.
        graph.mark_active("cadre.git");
        graph.mark_inactive("cadre.github");
        let recovered = graph.evaluate();
        assert_eq!(
            recovered.statuses["cadre.github"].state,
            PluginRuntimeLifecycle::Pending
        );
        assert!(recovered.statuses["cadre.github"].reasons.is_empty());
    }

    #[test]
    fn detects_injection_cycles_and_holds_both_members() {
        let mut graph = ServiceGraph::default();
        graph.upsert_plugin(PluginNodeSpec {
            plugin_id: "a".into(),
            enabled: true,
            provides: vec![prov("a.svc", "1.0.0")],
            inject: vec![inj("b.svc", "^1.0")],
        });
        graph.upsert_plugin(PluginNodeSpec {
            plugin_id: "b".into(),
            enabled: true,
            provides: vec![prov("b.svc", "1.0.0")],
            inject: vec![inj("a.svc", "^1.0")],
        });
        let eval = graph.evaluate();
        assert!(eval.activation_order.is_empty());
        assert!(!eval.statuses["a"].reasons.is_empty());
        assert!(!eval.statuses["b"].reasons.is_empty());
    }
}
