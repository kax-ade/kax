//! The `z.preprocess` transform, hand-ported — the one thing in this crate that does not come
//! from the artifact.
//!
//! # Why this is hand-written when everything else is generated
//!
//! `stateFromLegacyClass` (`packages/protocol/src/events.ts:219`) maps a pre-`state` peer's
//! legacy `class` field onto `state` and removes `class`. It runs *before* validation, and no
//! JSON Schema keyword can express it — so it is absent from both artifacts, and the two are
//! wrong about it in **opposite** directions: the codegen artifact rejects every legacy row
//! (`additionalProperties: false`), while the permissive artifact accepts it and derives
//! nothing. An implementation that validates against the permissive artifact, sees green and
//! concludes no transform is needed reports `dead` for a live human-started session.
//!
//! A runner with no transform must therefore not validate the 15 corpus vectors whose verdict
//! depends on this: against the permissive artifact they would report the corpus verdict for
//! all of them and prove nothing. `packages/protocol/go/conformance_test.go` used to skip them
//! for that reason; since #1000 it ports the migration too (`migrateLegacyClass`) and checks
//! their `output`/`absent`.
//!
//! This crate ports it instead, which is what lets `tests/conformance.rs` execute all 35
//! vectors rather than 20 — and, because the transform's output is then checked against the
//! *closed* artifact, actually demonstrates that `class` is gone and `state` is derived rather
//! than merely tolerated.
//!
//! # What the port costs
//!
//! This is a second implementation of a rule whose source of truth is TypeScript, and nothing
//! mechanical keeps the two in step. What keeps them honest is the corpus:
//! `schema/vectors/session-state.json`'s 15 vectors pin every branch of the mapping *and* the
//! post-parse output, so a divergence between this file and `events.ts` fails
//! `tests/conformance.rs`. A change to the transform that is not covered by a vector is
//! invisible here — which is the same exposure `schema/README.md` records for the TypeScript
//! side, not a new one.

use std::borrow::Cow;

use serde_json::{Map, Value};

use crate::generated::{RegistrySessionStatus, SessionState, SessionStatus};

/// Map a pre-`state` daemon's `class` onto a state (`events.ts:219`, design §8).
///
/// A legacy peer publishes no liveness of its own, so `status` — the only liveness it does
/// report — stands in for "its process runs". The test is `status === "running"`, **not**
/// `status !== "ended"`: `error` is not running, so a `human-started` session in `error` is
/// `dead` and not `occupied`. The corpus pins that distinction in its own vector, because it is
/// the one an independent implementer is most likely to get subtly wrong.
///
/// An unrecognised class falls to the `app-managed` branch rather than to a third behaviour —
/// again pinned by a vector, because "unknown class" is exactly where a second implementation
/// would be tempted to be cautious and return `occupied`, which is the reversal
/// `SessionState`'s documentation exists to prevent.
#[must_use]
pub fn state_from_legacy_class(session_class: Option<&str>, running: bool) -> SessionState {
    if session_class == Some("human-started") {
        return if running {
            SessionState::Occupied
        } else {
            SessionState::Dead
        };
    }
    if running {
        SessionState::Alive
    } else {
        SessionState::Dead
    }
}

/// `SessionSummary`'s preprocess (`events.ts:278`), which reads `status` as a [`SessionStatus`].
///
/// # Errors
///
/// Never. A value this cannot interpret is returned untouched, exactly as the TypeScript does —
/// the transform is not a validation step, and rejecting here would move a verdict out of the
/// artifact and into hand-written code.
#[must_use]
pub fn migrate_session_summary(value: &Value) -> Cow<'_, Value> {
    with_derived_state(value, |status| {
        // `SessionStatus.safeParse(row.status).data` in the source: an unrecognised status
        // becomes `undefined` rather than throwing. Ported through the generated enum rather
        // than by comparing the string directly, so that the set of statuses this reads stays
        // tied to the artifact. (Observationally the parse cannot change the outcome today —
        // only `"running"` is truthy for the test below, and `"running"` always parses. It is
        // ported anyway because the *next* branch added to the mapping might key on `ended`.)
        serde_json::from_value::<SessionStatus>(status.clone()).ok() == Some(SessionStatus::Running)
    })
}

/// `RegistrySession`'s preprocess (`relay.ts:127`), which reads `status` as a
/// [`RegistrySessionStatus`].
///
/// A separate function rather than a shared one because the source has two separate closures
/// over two separate status enums. They agree today — both are
/// `["running", "ended", "error"]` — and collapsing them here would hide the day they stop
/// agreeing behind a rename that compiles.
///
/// No corpus vector reaches this yet; `conformance_test.go` lists `RegistrySession` in its
/// transform map for the same reason, so that adding vectors for it runs them through the
/// migration rather than straight into the validator.
#[must_use]
pub fn migrate_registry_session(value: &Value) -> Cow<'_, Value> {
    with_derived_state(value, |status| {
        serde_json::from_value::<RegistrySessionStatus>(status.clone()).ok()
            == Some(RegistrySessionStatus::Running)
    })
}

/// Fill `state` from a legacy `class` when a peer sent only the latter, and drop `class`.
///
/// The two bail-outs are ports of `if (row.state !== undefined || row.class === undefined)`, and
/// both hinge on a JavaScript distinction that JSON does not have. `row.state !== undefined` is
/// true for an explicit `"state": null`, so a row carrying a null state is returned *untouched*
/// — hence `contains_key`, not "is a non-null value". The same reading gives `"class": null` the
/// other outcome: it is not `undefined`, so the migration runs, and `null` is not
/// `"human-started"`, so it takes the app-managed branch. Reading either as "absent" would
/// change the verdict for an input the corpus does not cover.
fn with_derived_state(value: &Value, is_running: impl Fn(&Value) -> bool) -> Cow<'_, Value> {
    let Some(row) = value.as_object() else {
        return Cow::Borrowed(value);
    };
    if row.contains_key("state") || !row.contains_key("class") {
        return Cow::Borrowed(value);
    }

    let legacy = row.get("class").and_then(Value::as_str).filter(|class| {
        // `legacy === "human-started" || legacy === "app-managed" ? legacy : undefined` — an
        // unrecognised class is narrowed away before it reaches the mapping, which is what
        // makes "unrecognised falls to the app-managed branch" a property of the *call site*
        // rather than of `state_from_legacy_class`.
        *class == "human-started" || *class == "app-managed"
    });
    let running = row.get("status").is_some_and(&is_running);
    let state = state_from_legacy_class(legacy, running);

    let mut out: Map<String, Value> = row.clone();
    out.remove("class");
    out.insert(
        "state".to_owned(),
        serde_json::to_value(state).expect("a fieldless enum always serialises"),
    );
    Cow::Owned(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The mapping table itself. `tests/conformance.rs` covers the same ground through the
    /// corpus; this covers it through the function, so a refactor that breaks the mapping is
    /// named here rather than only as a vector mismatch.
    #[test]
    fn the_mapping_matches_design_section_8() {
        assert_eq!(
            state_from_legacy_class(Some("human-started"), true),
            SessionState::Occupied
        );
        assert_eq!(
            state_from_legacy_class(Some("human-started"), false),
            SessionState::Dead
        );
        assert_eq!(
            state_from_legacy_class(Some("app-managed"), true),
            SessionState::Alive
        );
        assert_eq!(
            state_from_legacy_class(Some("app-managed"), false),
            SessionState::Dead
        );
        assert_eq!(state_from_legacy_class(None, true), SessionState::Alive);
        assert_eq!(state_from_legacy_class(None, false), SessionState::Dead);
    }

    #[test]
    fn a_null_state_bails_out_the_way_undefined_does_not() {
        // `"state": null` is not `undefined`, so the migration declines and `class` survives.
        let input = json!({"state": null, "class": "human-started", "status": "running"});
        assert_eq!(*migrate_session_summary(&input), input);

        // `"class": null` is not `undefined` either, so the migration *does* run and the null
        // narrows away to the app-managed branch.
        let input = json!({"class": null, "status": "running"});
        assert_eq!(
            *migrate_session_summary(&input),
            json!({"status": "running", "state": "alive"})
        );
    }

    #[test]
    fn a_non_object_is_returned_untouched() {
        for input in [json!(null), json!(7), json!("s"), json!([1])] {
            assert_eq!(*migrate_session_summary(&input), input);
        }
    }

    #[test]
    fn an_unparseable_status_is_not_running() {
        let input = json!({"class": "human-started", "status": "RUNNING"});
        assert_eq!(
            *migrate_session_summary(&input),
            json!({"status": "RUNNING", "state": "dead"})
        );
    }

    /// The two sites read two different status enums that happen to agree. If they ever stop
    /// agreeing, this is where it shows.
    #[test]
    fn both_sites_agree_on_what_running_means() {
        let input = json!({"class": "human-started", "status": "running"});
        assert_eq!(
            *migrate_session_summary(&input),
            *migrate_registry_session(&input)
        );
    }
}
