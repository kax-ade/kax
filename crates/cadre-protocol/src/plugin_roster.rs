//! The facts about a plugin roster that a reader repairing one needs, and that the generated types
//! cannot state on their own.
//!
//! Hand-written beside [`crate::generated`] for the reason [`crate::plugin_anchors`] is: the
//! artifact describes shapes, and "which `kind`s does this build know" or "is this string a plugin
//! id" is a rule about a shape, not a shape. The consumer is the tolerant daemon-event decoder in
//! `cadre-transport` (`decode_daemon_event_tolerant`), the Rust twin of
//! `packages/protocol/src/envelope.ts::decodeDaemonEventTolerant`.

use crate::generated::{
    PluginContribution, PluginContributionEditor, PluginContributionPanelSection,
    PluginContributionPanelView, PluginContributionService, PluginContributionTheme,
    PluginContributionWidget,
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
    }
}

/// Whether this build has a [`PluginContribution`] arm for `kind`.
#[must_use]
pub fn is_known_contribution_kind(kind: &str) -> bool {
    PLUGIN_CONTRIBUTION_KINDS.contains(&kind)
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
            });
            let decoded: PluginContribution =
                serde_json::from_value(raw).unwrap_or_else(|err| panic!("{kind}: {err}"));
            assert_eq!(contribution_kind(&decoded), *kind);
            assert!(is_known_contribution_kind(kind));
        }
        assert!(!is_known_contribution_kind("timeline"));
        assert!(!is_known_contribution_kind(""));
    }
}
