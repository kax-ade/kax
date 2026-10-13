//! Plugin composition: `requires`, extension points and the extensions that target them.
//!
//! A package may declare points it **owns** (`extensionPoint`) and contributions **to another
//! package's** point (`extension`), and may `require` other packages by id and version range. This
//! module decides, from one roster snapshot and the enabled set, which plugins are **blocked** --
//! loaded, but unable to run here -- and says why in one sentence per reason. Nothing here enables,
//! disables or installs anything: installing a requirement never turns it on, and a blocked plugin
//! keeps its switch. The daemon refuses a blocked plugin's service calls (`PluginsShared::
//! blocked_refusal`), and the client's broker skips blocked contributors.
//!
//! **A dependent never blocks the plugin it extends.** Every rule below blocks the package that
//! *declared* the requirement or the extension; an incompatible GitHub integration leaves Git
//! working. See the composition design (`docs/superpowers/specs/2026-10-13-…`) "Contracts,
//! extension points, and registration".

use std::collections::{BTreeMap, BTreeSet};

use cadre_protocol::generated::{PluginContribution, PluginManifest};

use super::packages::Roster;

/// Whether `name` (an extension point or contract) lives under `plugin_id`'s namespace:
/// `<plugin_id>.<one segment>`. A package can only own points named this way, which is what stops
/// one package from declaring a point another package's contributors would then trust.
#[must_use]
pub fn owned_by(name: &str, plugin_id: &str) -> bool {
    name.strip_prefix(plugin_id)
        .and_then(|rest| rest.strip_prefix('.'))
        .is_some_and(|rest| !rest.is_empty() && !rest.contains('.'))
}

/// The package version as a semver, or `None` for one this daemon cannot parse (which the loader
/// has already refused, so this is defensive).
fn version_of(manifest: &PluginManifest) -> Option<semver::Version> {
    semver::Version::parse(&manifest.version).ok()
}

/// Whether `range` admits `version`, comparing release versions as `engines.cadre` does.
fn admits(range: &str, version: &semver::Version) -> bool {
    semver::VersionReq::parse(range).is_ok_and(|req| {
        req.matches(&semver::Version::new(
            version.major,
            version.minor,
            version.patch,
        ))
    })
}

/// Every declared extension point on the roster, by name: its owner and contract version.
fn points(roster: &Roster) -> BTreeMap<String, (String, String)> {
    let mut points = BTreeMap::new();
    for package in roster.packages.values() {
        for contribution in &package.manifest.contributions {
            if let PluginContribution::PluginContributionExtensionPoint(point) = contribution {
                points.insert(
                    point.id.clone(),
                    (package.manifest.id.clone(), point.version.clone()),
                );
            }
        }
    }
    points
}

/// Why each plugin is blocked on this machine, keyed by plugin id; a plugin absent from the map is
/// not blocked. `enabled` is the persisted enabled set.
///
/// Reasons are evaluated against every **loaded** package, so a requirement that is present but
/// turned off blocks its dependent ("needs Git, which is turned off"), and one that is blocked
/// itself blocks transitively -- a chain is only as runnable as its least runnable link. A cycle in
/// `requires` blocks every member, named once.
#[must_use]
pub fn blocked_reasons(
    roster: &Roster,
    enabled: &BTreeSet<String>,
) -> BTreeMap<String, Vec<String>> {
    let points = points(roster);
    let name_of = |id: &str| {
        roster
            .packages
            .get(id)
            .map_or_else(|| id.to_owned(), |package| package.manifest.name.clone())
    };
    // Direct reasons first: each package against the roster as it stands.
    let mut direct: BTreeMap<String, Vec<String>> = BTreeMap::new();
    // The edges whose target is otherwise satisfied, for the transitive and cycle passes.
    let mut edges: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for package in roster.packages.values() {
        let manifest = &package.manifest;
        let mut reasons = Vec::new();
        let mut needs = BTreeSet::new();
        for (id, range) in manifest.requires.iter().flatten() {
            match roster.packages.get(id) {
                None => reasons.push(format!("Needs {id}, which is not installed.")),
                Some(required) => {
                    let label = &required.manifest.name;
                    match version_of(&required.manifest) {
                        Some(version) if admits(range, &version) => {
                            if enabled.contains(id) {
                                needs.insert(id.clone());
                            } else {
                                reasons.push(format!("Needs {label}, which is turned off."));
                            }
                        }
                        _ => reasons.push(format!(
                            "Needs {label} {range}, and this machine has {}.",
                            required.manifest.version
                        )),
                    }
                }
            }
        }
        for contribution in &manifest.contributions {
            let PluginContribution::PluginContributionExtension(extension) = contribution else {
                continue;
            };
            match points.get(&extension.target) {
                None => reasons.push(format!(
                    "Extends {}, which no installed plugin provides.",
                    extension.target
                )),
                Some((owner, version)) => {
                    let label = name_of(owner);
                    let compatible = semver::Version::parse(version)
                        .is_ok_and(|version| admits(&extension.version, &version));
                    if !compatible {
                        reasons.push(format!(
                            "Extends {} {}, and {label} provides {version}.",
                            extension.target, extension.version
                        ));
                    } else if !enabled.contains(owner) {
                        reasons.push(format!("Extends {label}, which is turned off."));
                    } else {
                        needs.insert(owner.clone());
                    }
                }
            }
        }
        if !reasons.is_empty() {
            direct.insert(manifest.id.clone(), reasons);
        }
        edges.insert(manifest.id.clone(), needs);
    }

    // Cycles in the dependency graph: every member is blocked, with the cycle named once.
    let mut blocked = direct;
    for cycle in cycles(&edges) {
        let names: Vec<String> = cycle.iter().map(|id| name_of(id)).collect();
        let sentence = format!("Its requirements form a cycle: {}.", names.join(" → "));
        for id in &cycle {
            blocked
                .entry(id.clone())
                .or_default()
                .push(sentence.clone());
        }
    }

    // Transitive: a satisfied edge to a blocked plugin blocks the dependent. Iterated to a fixed
    // point; each round can only add, and there are finitely many plugins.
    loop {
        let mut added = false;
        for (id, needs) in &edges {
            for need in needs {
                if blocked.contains_key(need) {
                    let sentence = format!("Needs {}, which cannot run here.", name_of(need));
                    let reasons = blocked.entry(id.clone()).or_default();
                    if !reasons.contains(&sentence) {
                        reasons.push(sentence);
                        added = true;
                    }
                }
            }
        }
        if !added {
            break;
        }
    }
    for reasons in blocked.values_mut() {
        reasons.truncate(32);
    }
    blocked
}

/// The members of every dependency cycle: each strongly connected component with more than one
/// plugin, or one plugin requiring itself, in edge order. Tarjan's algorithm, so the work is linear
/// in the graph -- an enumeration of paths is exponential in it, and this runs on every roster
/// read and every service admission.
fn cycles(edges: &BTreeMap<String, BTreeSet<String>>) -> Vec<Vec<String>> {
    struct Walk<'a> {
        edges: &'a BTreeMap<String, BTreeSet<String>>,
        index: BTreeMap<&'a str, usize>,
        low: BTreeMap<&'a str, usize>,
        stack: Vec<&'a str>,
        on_stack: BTreeSet<&'a str>,
        next: usize,
        found: Vec<Vec<String>>,
    }
    impl<'a> Walk<'a> {
        fn visit(&mut self, node: &'a str) {
            self.index.insert(node, self.next);
            self.low.insert(node, self.next);
            self.next += 1;
            self.stack.push(node);
            self.on_stack.insert(node);
            let edges = self.edges;
            for next in edges.get(node).into_iter().flatten() {
                let next = next.as_str();
                if !self.index.contains_key(next) {
                    if !edges.contains_key(next) {
                        continue;
                    }
                    self.visit(next);
                    let low = self.low[node].min(self.low[next]);
                    self.low.insert(node, low);
                } else if self.on_stack.contains(next) {
                    let low = self.low[node].min(self.index[next]);
                    self.low.insert(node, low);
                }
            }
            if self.low[node] == self.index[node] {
                let mut component = Vec::new();
                while let Some(top) = self.stack.pop() {
                    self.on_stack.remove(top);
                    component.push(top.to_owned());
                    if top == node {
                        break;
                    }
                }
                component.reverse();
                let looped = edges.get(node).is_some_and(|needs| needs.contains(node));
                if component.len() > 1 || looped {
                    self.found.push(component);
                }
            }
        }
    }
    let mut walk = Walk {
        edges,
        index: BTreeMap::new(),
        low: BTreeMap::new(),
        stack: Vec::new(),
        on_stack: BTreeSet::new(),
        next: 0,
        found: Vec::new(),
    };
    for node in edges.keys() {
        if !walk.index.contains_key(node.as_str()) {
            walk.visit(node);
        }
    }
    walk.found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::packages::{LoadedPackage, Roster};
    use std::path::PathBuf;

    fn package(manifest: serde_json::Value) -> LoadedPackage {
        let manifest: PluginManifest = serde_json::from_value(manifest).unwrap();
        LoadedPackage::for_tests(manifest, PathBuf::from("/x"))
    }

    fn roster(manifests: Vec<serde_json::Value>) -> Roster {
        let mut roster = Roster::default();
        for manifest in manifests {
            let package = package(manifest);
            roster.packages.insert(package.manifest.id.clone(), package);
        }
        roster
    }

    fn manifest(id: &str, version: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut base = serde_json::json!({
            "id": id, "name": id, "version": version, "engines": { "cadre": "*" },
            "permissions": [], "contributions": [],
        });
        base.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        base
    }

    fn git() -> serde_json::Value {
        manifest(
            "cadre.git-panel",
            "0.2.0",
            serde_json::json!({ "contributions": [
                { "kind": "extensionPoint", "id": "cadre.git-panel.reviewRequests", "version": "1.0.0", "mode": "collection" },
            ]}),
        )
    }

    fn forge(id: &str, range: &str) -> serde_json::Value {
        manifest(
            id,
            "0.1.0",
            serde_json::json!({
                "requires": { "cadre.git-panel": ">=0.2.0" },
                "contributions": [
                    { "kind": "service", "id": format!("{id}.service"), "name": "s", "scope": { "min": "session", "max": "session" }, "runtime": "daemon", "methods": [{ "name": "reviewRequests", "access": "read" }] },
                    { "kind": "extension", "id": format!("{id}.reviews"), "target": "cadre.git-panel.reviewRequests", "version": range, "handler": "reviewRequests" },
                ],
            }),
        )
    }

    fn on(ids: &[&str]) -> BTreeSet<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    #[test]
    fn points_are_owned_only_under_their_plugin_id() {
        assert!(owned_by(
            "cadre.git-panel.reviewRequests",
            "cadre.git-panel"
        ));
        assert!(!owned_by("cadre.git-panel.reviewRequests", "cadre.git"));
        assert!(!owned_by("cadre.git-panel", "cadre.git-panel"));
        assert!(!owned_by("cadre.git-panel.a.b", "cadre.git-panel"));
        assert!(!owned_by("cadre.git-panelx.a", "cadre.git-panel"));
    }

    #[test]
    fn a_satisfied_forge_is_not_blocked_and_git_never_is() {
        let roster = roster(vec![git(), forge("cadre.github", "^1.0.0")]);
        assert!(blocked_reasons(&roster, &on(&["cadre.git-panel", "cadre.github"])).is_empty());
    }

    #[test]
    fn a_disabled_or_missing_requirement_blocks_the_dependent_only() {
        let both = roster(vec![git(), forge("cadre.github", "^1.0.0")]);
        let blocked = blocked_reasons(&both, &on(&["cadre.github"]));
        assert_eq!(blocked.keys().collect::<Vec<_>>(), vec!["cadre.github"]);
        assert!(blocked["cadre.github"]
            .iter()
            .any(|reason| reason.contains("turned off")));
        let alone = roster(vec![forge("cadre.github", "^1.0.0")]);
        let blocked = blocked_reasons(&alone, &on(&["cadre.github"]));
        assert!(blocked["cadre.github"]
            .iter()
            .any(|reason| reason.contains("not installed")));
        assert!(blocked["cadre.github"]
            .iter()
            .any(|reason| reason.contains("no installed plugin provides")));
    }

    #[test]
    fn an_incompatible_contract_blocks_that_contributor_alone() {
        let roster = roster(vec![
            git(),
            forge("cadre.github", "^1.0.0"),
            forge("cadre.gitlab", "^2.0.0"),
        ]);
        let blocked = blocked_reasons(
            &roster,
            &on(&["cadre.git-panel", "cadre.github", "cadre.gitlab"]),
        );
        assert_eq!(blocked.keys().collect::<Vec<_>>(), vec!["cadre.gitlab"]);
        assert!(blocked["cadre.gitlab"][0].contains("provides 1.0.0"));
    }

    #[test]
    fn an_out_of_range_requirement_names_both_versions() {
        let roster = roster(vec![
            manifest("cadre.git-panel", "0.1.0", serde_json::json!({})),
            manifest(
                "cadre.github",
                "0.1.0",
                serde_json::json!({ "requires": { "cadre.git-panel": ">=0.2.0" } }),
            ),
        ]);
        let blocked = blocked_reasons(&roster, &on(&["cadre.git-panel", "cadre.github"]));
        assert_eq!(
            blocked["cadre.github"],
            vec!["Needs cadre.git-panel >=0.2.0, and this machine has 0.1.0.".to_owned()]
        );
    }

    #[test]
    fn a_dense_requirement_graph_is_answered_in_linear_time() {
        // Every plugin requiring every other: exponential to enumerate by paths, instant by SCC.
        let ids: Vec<String> = (0..40).map(|n| format!("a.p{n}")).collect();
        let manifests = ids
            .iter()
            .map(|id| {
                let requires: serde_json::Map<String, serde_json::Value> = ids
                    .iter()
                    .filter(|other| *other != id)
                    .map(|other| (other.clone(), serde_json::json!("*")))
                    .collect();
                manifest(id, "1.0.0", serde_json::json!({ "requires": requires }))
            })
            .collect();
        let roster = roster(manifests);
        let enabled: BTreeSet<String> = ids.iter().cloned().collect();
        let started = std::time::Instant::now();
        let blocked = blocked_reasons(&roster, &enabled);
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(blocked.len(), 40);
    }

    #[test]
    fn a_cycle_blocks_every_member_and_blocking_is_transitive() {
        let roster = roster(vec![
            manifest(
                "a.one",
                "1.0.0",
                serde_json::json!({ "requires": { "a.two": "*" } }),
            ),
            manifest(
                "a.two",
                "1.0.0",
                serde_json::json!({ "requires": { "a.one": "*" } }),
            ),
            manifest(
                "a.three",
                "1.0.0",
                serde_json::json!({ "requires": { "a.one": "*" } }),
            ),
        ]);
        let blocked = blocked_reasons(&roster, &on(&["a.one", "a.two", "a.three"]));
        assert!(blocked["a.one"][0].contains("cycle"));
        assert!(blocked["a.two"][0].contains("cycle"));
        assert!(blocked["a.three"]
            .iter()
            .any(|reason| reason.contains("cannot run here")));
    }
}
