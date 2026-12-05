//! The plugin scope chain, read off a `plugin.call`'s context.
//!
//! The Rust twin of `packages/protocol/src/plugin-anchors.ts`; keep the two in step. A plugin
//! instance is bound by a chain of anchors -- `app < machine < project < session` -- and its level
//! is the deepest link it holds. On the wire `machine_id` is required, so the chain can never be
//! broken here: the level is [`PluginScopeLevel::Session`] if a session is named, else
//! [`PluginScopeLevel::Project`] if a directory is, else [`PluginScopeLevel::Machine`].
//! [`PluginScopeLevel::App`] never reaches a daemon: an app-level contribution has no service.
//!
//! Hand-written beside [`crate::generated`] for the reason `binding` and `lifecycle` are: the
//! artifact describes shapes, and a rule for ranking one shape's fields is not a shape.

use crate::generated::{
    PluginContextRef, PluginContribution, PluginManifest, PluginScope, PluginScopeLevel,
};

fn named(value: Option<&str>) -> bool {
    value.is_some_and(|s| !s.trim().is_empty())
}

/// The level a call is made at: the deepest link its context names.
#[must_use]
pub fn plugin_level_of(context: &PluginContextRef) -> PluginScopeLevel {
    if named(context.session_id.as_deref()) {
        PluginScopeLevel::Session
    } else if named(context.workspace_path.as_deref()) {
        PluginScopeLevel::Project
    } else {
        PluginScopeLevel::Machine
    }
}

#[must_use]
pub fn level_rank(level: PluginScopeLevel) -> u8 {
    match level {
        PluginScopeLevel::App => 0,
        PluginScopeLevel::Machine => 1,
        PluginScopeLevel::Project => 2,
        PluginScopeLevel::Session => 3,
    }
}

#[must_use]
pub fn level_at_least(level: PluginScopeLevel, floor: PluginScopeLevel) -> bool {
    level_rank(level) >= level_rank(floor)
}

/// The declared scope of one contribution, or `None` for a theme or an id the manifest lacks.
#[must_use]
pub fn contribution_scope(manifest: &PluginManifest, contribution_id: &str) -> Option<PluginScope> {
    manifest
        .contributions
        .iter()
        .find_map(|contribution| match contribution {
            PluginContribution::PluginContributionEditor(editor)
                if editor.id == contribution_id =>
            {
                Some(editor.scope.clone())
            }
            PluginContribution::PluginContributionWidget(widget)
                if widget.id == contribution_id =>
            {
                Some(widget.scope.clone())
            }
            PluginContribution::PluginContributionService(service)
                if service.id == contribution_id =>
            {
                Some(service.scope.clone())
            }
            // The two panel arms declare a `scope` as well, and this is the fence that reads it:
            // omitting them here would answer "no scope" for an id that has one, which is a fence
            // that silently stops fencing rather than one that refuses.
            PluginContribution::PluginContributionPanelSection(section)
                if section.id == contribution_id =>
            {
                Some(section.scope.clone())
            }
            PluginContribution::PluginContributionPanelView(view) if view.id == contribution_id => {
                Some(view.scope.clone())
            }
            // An extension runs as its package's service, so it is fenced by that service's
            // scope: a broker call cannot reach a session-scoped handler with project anchors.
            PluginContribution::PluginContributionExtension(extension)
                if extension.id == contribution_id =>
            {
                manifest.contributions.iter().find_map(|other| match other {
                    PluginContribution::PluginContributionService(service) => {
                        Some(service.scope.clone())
                    }
                    _ => None,
                })
            }
            _ => None,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::{
        PluginContributionEditor, PluginContributionService, PluginContributionTheme,
        PluginEngines, PluginThemeDensity, PluginThemePalette,
    };

    fn context(session: Option<&str>, path: Option<&str>) -> PluginContextRef {
        PluginContextRef {
            machine_id: "m".into(),
            session_id: session.map(Into::into),
            workspace_path: path.map(Into::into),
        }
    }

    #[test]
    fn the_level_is_the_deepest_link_present() {
        assert_eq!(
            plugin_level_of(&context(None, None)),
            PluginScopeLevel::Machine
        );
        assert_eq!(
            plugin_level_of(&context(None, Some("/p"))),
            PluginScopeLevel::Project
        );
        assert_eq!(
            plugin_level_of(&context(Some("s"), Some("/p"))),
            PluginScopeLevel::Session
        );
        // An older client's session call names no directory; the session is still the level.
        assert_eq!(
            plugin_level_of(&context(Some("s"), None)),
            PluginScopeLevel::Session
        );
        // A blank link is no link.
        assert_eq!(
            plugin_level_of(&context(Some(" "), None)),
            PluginScopeLevel::Machine
        );
        assert_eq!(
            plugin_level_of(&context(None, Some(""))),
            PluginScopeLevel::Machine
        );
    }

    #[test]
    fn levels_order_app_machine_project_session() {
        assert!(level_at_least(
            PluginScopeLevel::Session,
            PluginScopeLevel::Project
        ));
        assert!(level_at_least(
            PluginScopeLevel::Project,
            PluginScopeLevel::Project
        ));
        assert!(!level_at_least(
            PluginScopeLevel::Machine,
            PluginScopeLevel::Project
        ));
        assert!(!level_at_least(
            PluginScopeLevel::App,
            PluginScopeLevel::Machine
        ));
    }

    #[test]
    fn a_contribution_scope_is_read_by_id_and_a_theme_has_none() {
        let scope = |min, max| PluginScope { min, max };
        let palette = PluginThemePalette {
            bg: "#000000".into(),
            surface: "#000000".into(),
            fg: "#000000".into(),
            muted: "#000000".into(),
            border: "#000000".into(),
            accent: "#000000".into(),
            accent_fg: "#000000".into(),
            ok: "#000000".into(),
            warn: "#000000".into(),
            err: "#000000".into(),
        };
        let manifest = PluginManifest {
            id: "p".into(),
            name: "P".into(),
            version: "1.0.0".into(),
            engines: PluginEngines { cadre: "*".into() },
            icon: None,
            description: None,
            permissions: vec![],
            settings: None,
            requires: None,
            provides: None,
            inject: None,
            hooks: None,
            skills: None,
            prompts: None,
            vcs_status: None,
            contributions: vec![
                PluginContribution::PluginContributionEditor(PluginContributionEditor {
                    kind: "editor".into(),
                    id: "p.editor".into(),
                    title: "P".into(),
                    entry: "frame/p.editor.html".into(),
                    scope: scope(PluginScopeLevel::Project, PluginScopeLevel::Session),
                    frame: None,
                }),
                PluginContribution::PluginContributionService(PluginContributionService {
                    kind: "service".into(),
                    id: "p.service".into(),
                    name: "P".into(),
                    scope: scope(PluginScopeLevel::Machine, PluginScopeLevel::Machine),
                    runtime: None,
                    entry: None,
                    methods: None,
                    tools: None,
                    cancellable: None,
                    lifecycle: None,
                }),
                PluginContribution::PluginContributionTheme(PluginContributionTheme {
                    kind: "theme".into(),
                    id: "p.theme".into(),
                    name: "P".into(),
                    radius: "4px".into(),
                    density: PluginThemeDensity::Compact,
                    light: palette.clone(),
                    dark: palette,
                    fonts: None,
                    surface: None,
                }),
            ],
        };
        assert_eq!(
            contribution_scope(&manifest, "p.editor").map(|s| s.min),
            Some(PluginScopeLevel::Project)
        );
        assert_eq!(
            contribution_scope(&manifest, "p.service").map(|s| s.max),
            Some(PluginScopeLevel::Machine)
        );
        assert!(contribution_scope(&manifest, "p.theme").is_none());
        assert!(contribution_scope(&manifest, "nope").is_none());
    }

    /// An extension is fenced by its package's service scope, so a broker call cannot reach a
    /// session-scoped handler with project anchors alone.
    #[test]
    fn an_extension_takes_its_service_scope() {
        let manifest: PluginManifest = serde_json::from_value(serde_json::json!({
            "id": "acme.forge", "name": "F", "version": "1.0.0", "engines": { "cadre": "*" },
            "permissions": [], "contributions": [
                { "kind": "service", "id": "acme.forge.s", "name": "S", "runtime": "daemon",
                  "scope": { "min": "session", "max": "session" } },
                { "kind": "extension", "id": "acme.forge.r", "target": "a.b.c", "version": "^1", "handler": "x" },
            ],
        }))
        .unwrap();
        let scope = contribution_scope(&manifest, "acme.forge.r").expect("a scope");
        assert_eq!(scope.min, crate::generated::PluginScopeLevel::Session);
    }
}
