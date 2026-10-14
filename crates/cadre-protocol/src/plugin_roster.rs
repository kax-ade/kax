//! The facts about a plugin roster that a reader repairing one needs, and that the generated types
//! cannot state on their own.
//!
//! Hand-written beside [`crate::generated`] for the reason [`crate::plugin_anchors`] is: the
//! artifact describes shapes, and "which `kind`s does this build know" or "is this string a plugin
//! id" is a rule about a shape, not a shape. The consumer is the tolerant daemon-event decoder in
//! `cadre-transport` (`decode_daemon_event_tolerant`), the Rust twin of
//! `packages/protocol/src/envelope.ts::decodeDaemonEventTolerant`.

use crate::generated::{
    PluginContribution, PluginContributionAgentProvider, PluginContributionEditor,
    PluginContributionExtension, PluginContributionExtensionPoint, PluginContributionPanelSection,
    PluginContributionPanelView, PluginContributionService, PluginContributionTheme,
    PluginContributionWidget, PluginPermission,
};

/// The `kind` of every arm [`PluginContribution`] declares, read off the generated `KIND` consts.
///
/// A list rather than something derived at run time, because the generated enum has no iterator
/// over its arms. Two fences keep it from drifting, and drift here would be silent in the way the
/// TypeScript's `CONTRIBUTION_KINDS` comment warns about -- a kind missing from this list is
/// reported as a *malformed* package instead of one from a newer build:
///
/// - [`contribution_kind`] matches the enum **exhaustively**, so a new generated arm is a compile
///   error there until someone adds it, and its test holds this list to that match;
/// - a test reads the committed artifact's `PluginContribution.anyOf` and holds this list to the
///   `const` of every arm it names.
pub const PLUGIN_CONTRIBUTION_KINDS: &[&str] = &[
    PluginContributionEditor::KIND,
    PluginContributionWidget::KIND,
    PluginContributionTheme::KIND,
    PluginContributionService::KIND,
    PluginContributionPanelSection::KIND,
    PluginContributionPanelView::KIND,
    PluginContributionExtensionPoint::KIND,
    PluginContributionExtension::KIND,
    PluginContributionAgentProvider::KIND,
];

/// The `kind` literal of a decoded contribution. Exhaustive on purpose: see
/// [`PLUGIN_CONTRIBUTION_KINDS`].
#[must_use]
pub fn contribution_kind(contribution: &PluginContribution) -> &'static str {
    match contribution {
        PluginContribution::PluginContributionEditor(_) => PluginContributionEditor::KIND,
        PluginContribution::PluginContributionWidget(_) => PluginContributionWidget::KIND,
        PluginContribution::PluginContributionTheme(_) => PluginContributionTheme::KIND,
        PluginContribution::PluginContributionService(_) => PluginContributionService::KIND,
        PluginContribution::PluginContributionPanelSection(_) => {
            PluginContributionPanelSection::KIND
        }
        PluginContribution::PluginContributionPanelView(_) => PluginContributionPanelView::KIND,
        PluginContribution::PluginContributionExtensionPoint(_) => {
            PluginContributionExtensionPoint::KIND
        }
        PluginContribution::PluginContributionExtension(_) => PluginContributionExtension::KIND,
        PluginContribution::PluginContributionAgentProvider(_) => {
            PluginContributionAgentProvider::KIND
        }
    }
}

/// Whether this build has a [`PluginContribution`] arm for `kind`.
#[must_use]
pub fn is_known_contribution_kind(kind: &str) -> bool {
    PLUGIN_CONTRIBUTION_KINDS.contains(&kind)
}

/// A permission's spelling on the wire, which is also its spelling in a manifest and in
/// `installed.json`.
///
/// A `match` rather than `serde_json::to_value(..)`, for [`crate::binding::vendor_wire_name`]'s
/// reason and with its fence: [`permission_wire_names_agree_with_serde`] asserts the two agree, so
/// this cannot drift from the `rename` attributes in [`crate::generated`]. The daemon needs the
/// string form because the installed-package index stores permissions as **strings** — a build that
/// meets a value it does not know must keep it rather than fail the record — and the comparison the
/// widening rule makes is between a decoded manifest and those strings.
///
/// Exhaustive: a permission added to the zod enum stops this compiling until it is listed, which is
/// the same fence [`contribution_kind`] has and for the same reason.
#[must_use]
pub fn permission_wire_name(permission: PluginPermission) -> &'static str {
    match permission {
        PluginPermission::Network => "network",
        PluginPermission::Storage => "storage",
        PluginPermission::Downloads => "downloads",
        PluginPermission::Panel => "panel",
        PluginPermission::DataSessions => "data:sessions",
        PluginPermission::DataGit => "data:git",
        PluginPermission::DataFiles => "data:files",
    }
}

/// The [`PluginPermission`] a wire string names, or `None` for one this build does not know.
///
/// The inverse of [`permission_wire_name`], and a `match` rather than `serde_json::from_value(..)`
/// for its reason. `None` is a real answer and not a failure: the installed-package index stores
/// permissions as strings so a build that meets a value a newer one wrote keeps the record rather
/// than dropping it, and this is where such a value is dropped **at the boundary** — the wire type
/// is the closed enum, so an unknown permission cannot be carried onto it, and a caller wanting to
/// name what was added can only name the members it has a word for.
///
/// The fence is [`permission_wire_names_agree_with_serde`], which holds this pair to the generated
/// enum's own `rename` attributes in both directions, so the round trip cannot lose a member.
#[must_use]
pub fn permission_from_wire_name(name: &str) -> Option<PluginPermission> {
    match name {
        "network" => Some(PluginPermission::Network),
        "storage" => Some(PluginPermission::Storage),
        "downloads" => Some(PluginPermission::Downloads),
        "panel" => Some(PluginPermission::Panel),
        "data:sessions" => Some(PluginPermission::DataSessions),
        "data:git" => Some(PluginPermission::DataGit),
        "data:files" => Some(PluginPermission::DataFiles),
        _ => None,
    }
}

/// The Zod `PluginId` grammar: `^[a-z0-9][a-z0-9-]{0,63}(\.[a-z0-9][a-z0-9-]{0,63})?$`. One or two
/// names of lower-case letters, digits and `-`, each starting with a letter or digit, joined by a
/// single `.`.
///
/// The generated type carries a plugin id as a bare `String`, so this is the one place a Rust
/// reader can hold one to the grammar. The daemon's package loader uses it because an id becomes a
/// path segment on its disk; the roster repair uses it because an id scraped out of an entry that
/// already failed to parse must not be passed on unchecked.
#[must_use]
pub fn is_plugin_id(id: &str) -> bool {
    let name = |part: &str| {
        part.len() <= 64
            && part
                .bytes()
                .next()
                .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    let mut parts = id.split('.');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(first), None, None) => name(first),
        (Some(first), Some(second), None) => name(first) && name(second),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The list is the artifact's, not a transcription of it: every arm `PluginContribution.anyOf`
    /// names, by the `const` its `kind` is pinned to.
    #[test]
    fn the_known_kinds_are_exactly_the_artifacts_contribution_arms() {
        let path = crate::artifact_path(crate::PERMISSIVE_ARTIFACT);
        let artifact: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("the artifact")).unwrap();
        let defs = &artifact["$defs"];
        let mut from_artifact: Vec<String> = defs["PluginContribution"]["anyOf"]
            .as_array()
            .expect("PluginContribution is an anyOf")
            .iter()
            .map(|arm| {
                let name = arm["$ref"]
                    .as_str()
                    .and_then(|r| r.strip_prefix("#/$defs/"))
                    .expect("each arm is a $ref");
                defs[name]["properties"]["kind"]["const"]
                    .as_str()
                    .unwrap_or_else(|| panic!("{name}.kind is a const"))
                    .to_string()
            })
            .collect();
        from_artifact.sort();
        let mut listed: Vec<String> = PLUGIN_CONTRIBUTION_KINDS
            .iter()
            .map(|k| k.to_string())
            .collect();
        listed.sort();
        assert_eq!(listed, from_artifact);
    }

    /// Each listed kind decodes as the arm [`contribution_kind`] names it by, so the list and the
    /// exhaustive match cannot disagree about which kind is which arm.
    #[test]
    fn every_listed_kind_decodes_as_the_arm_the_exhaustive_match_names() {
        let scope = serde_json::json!({ "min": "app", "max": "app" });
        let palette = serde_json::json!({
            "bg": "#000000", "surface": "#000000", "fg": "#000000", "muted": "#000000",
            "border": "#000000", "accent": "#000000", "accentFg": "#000000", "ok": "#000000",
            "warn": "#000000", "err": "#000000",
        });
        for kind in PLUGIN_CONTRIBUTION_KINDS {
            let raw = serde_json::json!({
                "kind": kind, "id": "x", "title": "X", "name": "X", "entry": "frame/x.html",
                "scope": scope, "panel": "summary", "radius": "4px", "density": "compact",
                "light": palette, "dark": palette,
                // The composition arms: a point's mode and contract version, an extension's target.
                "mode": "collection", "version": "1.0.0", "target": "a.b.c", "handler": "h",
                // The provider arm's descriptor, at its smallest.
                "provider": { "providerId": "x", "label": "X", "productName": "X", "drivers": [],
                    "capabilities": {} },
            });
            let decoded: PluginContribution =
                serde_json::from_value(raw).unwrap_or_else(|err| panic!("{kind}: {err}"));
            assert_eq!(contribution_kind(&decoded), *kind);
            assert!(is_known_contribution_kind(kind));
        }
        assert!(!is_known_contribution_kind("timeline"));
        assert!(!is_known_contribution_kind(""));
    }

    /// [`permission_wire_name`] is the `rename` attribute, not a second spelling of it -- and the
    /// values it produces are the ones the artifact publishes, so the string form the daemon writes
    /// into `installed.json` and the string a manifest may carry are the same string.
    ///
    /// Read off the artifact rather than from a hand-written list here, because a list here would be
    /// the very kind of transcription this test exists to replace: the enum's `enum` array in
    /// `plugin.schema.json` is what a *manifest author* is held to, and a permission that appeared
    /// there but not in this match would be one no index could ever record.
    #[test]
    fn permission_wire_names_agree_with_serde() {
        use serde_json::json;
        let every = [
            PluginPermission::Network,
            PluginPermission::Storage,
            PluginPermission::Downloads,
            PluginPermission::Panel,
            PluginPermission::DataSessions,
            PluginPermission::DataGit,
            PluginPermission::DataFiles,
        ];
        for permission in every {
            assert_eq!(
                serde_json::to_value(permission).unwrap(),
                json!(permission_wire_name(permission))
            );
        }

        let path = crate::artifact_path(crate::PERMISSIVE_ARTIFACT);
        let artifact: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("the artifact")).unwrap();
        let mut from_artifact: Vec<String> = artifact["$defs"]["PluginPermission"]["enum"]
            .as_array()
            .expect("PluginPermission is a closed enum")
            .iter()
            .map(|value| value.as_str().expect("each member is a string").to_string())
            .collect();
        let mut named: Vec<String> = every
            .iter()
            .map(|permission| permission_wire_name(*permission).to_string())
            .collect();
        from_artifact.sort();
        named.sort();
        assert_eq!(named, from_artifact);
    }
}
