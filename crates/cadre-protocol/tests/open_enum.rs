//! The Rust half of "preserve any unknown wire string".
//!
//! `packages/protocol/src/open-enum.ts` states the rule and `packages/protocol/schema/emit.ts`
//! writes it into both artifacts as `x-open-enum`; this file measures what the generated types
//! do with it. The claim is stronger than the one `.catch()`/`OPEN_ENUMS` makes and the
//! difference is the whole reason the second mechanism exists: a degrade answers "the peer did
//! not say", while an open enum hands back *the value the peer sent*.
//!
//! Three ways this could regress silently, and one test each:
//!
//! - the generator stops reading the marker and emits a bare `String`, which still round-trips
//!   but loses the vocabulary a `match` needs;
//! - the generator emits a *closed* enum, which rejects a message a TypeScript peer accepts —
//!   the #108 failure with a new name;
//! - `Unknown` is emitted but serialises as something other than the original string, so the
//!   value survives the decode and not the re-encode. That is the subtle one: nothing upstream
//!   would notice, and a relay or an archive would rewrite a peer's value in passing.

use cadre_protocol::generated::{
    FsError, InjectedSpan, PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionErrorData,
    ToolCallData, ToolCallStatus, ToolKind,
};
use serde_json::json;

#[test]
fn a_known_member_decodes_to_its_own_variant() {
    assert_eq!(serde_json::from_value::<ToolKind>(json!("read")).unwrap(), ToolKind::Read);
    assert_eq!(
        serde_json::from_value::<ToolCallStatus>(json!("in_progress")).unwrap(),
        ToolCallStatus::InProgress
    );
    assert_eq!(
        serde_json::from_value::<PlanEntryStatus>(json!("completed")).unwrap(),
        PlanEntryStatus::Completed
    );
    assert_eq!(
        serde_json::from_value::<PlanEntryPriority>(json!("high")).unwrap(),
        PlanEntryPriority::High
    );
}

#[test]
fn an_unknown_member_decodes_rather_than_failing_the_message() {
    let kind: ToolKind = serde_json::from_value(json!("sandbox_exec")).unwrap();
    assert_eq!(kind, ToolKind::Unknown("sandbox_exec".to_owned()));
    assert_eq!(kind.as_str(), "sandbox_exec");
}

/// The half a degrade cannot do: what went in comes back out, byte for byte.
#[test]
fn an_unknown_member_round_trips_unchanged() {
    for wire in ["sandbox_exec", "_cadre_terminal", "read_many"] {
        let kind: ToolKind = serde_json::from_value(json!(wire)).unwrap();
        assert_eq!(serde_json::to_value(&kind).unwrap(), json!(wire));
    }
    // And a known one is not rewritten either, which is what makes the two indistinguishable
    // to a peer downstream.
    let kind: ToolKind = serde_json::from_value(json!("execute")).unwrap();
    assert_eq!(serde_json::to_value(&kind).unwrap(), json!("execute"));
}

#[test]
fn openness_is_about_the_member_set_not_the_type() {
    assert!(serde_json::from_value::<ToolKind>(json!(7)).is_err());
    assert!(serde_json::from_value::<ToolKind>(json!(null)).is_err());
    assert!(serde_json::from_value::<ToolKind>(json!({ "kind": "read" })).is_err());
}

#[test]
fn the_known_members_are_reachable_as_data() {
    assert!(ToolKind::KNOWN.contains(&"switch_mode"));
    assert_eq!(ToolKind::KNOWN.len(), 10);
    assert_eq!(ToolCallStatus::KNOWN, &["pending", "in_progress", "completed", "failed"]);
}

/// The carriers, not just the enums: an unknown value must not cost the caller the rest of the
/// message it arrived on. This is the failure #108 recorded for `pathStyle` — a whole
/// `uplink.hello` refused over one unreadable field — restated for the new mechanism.
#[test]
fn an_unknown_member_does_not_cost_the_rest_of_the_message() {
    let call: ToolCallData = serde_json::from_value(json!({
        "toolCallId": "t1", "name": "Bash", "kind": "sandbox_exec", "status": "queued",
    }))
    .unwrap();
    assert_eq!(call.tool_call_id, "t1");
    assert_eq!(call.name, "Bash");
    assert_eq!(call.kind, Some(ToolKind::Unknown("sandbox_exec".to_owned())));
    assert_eq!(call.status, Some(ToolCallStatus::Unknown("queued".to_owned())));

    let entry: PlanEntry = serde_json::from_value(json!({
        "content": "port the shell subsystem", "priority": "urgent", "status": "blocked",
    }))
    .unwrap();
    assert_eq!(entry.content, "port the shell subsystem");
    assert_eq!(entry.priority, PlanEntryPriority::Unknown("urgent".to_owned()));

    let error: SessionErrorData = serde_json::from_value(json!({
        "message": "refused", "denied": "vendor-requires-login",
    }))
    .unwrap();
    assert_eq!(error.message, "refused");
    assert_eq!(
        error.denied.as_ref().map(cadre_protocol::generated::ModeRefusalReason::as_str),
        Some("vendor-requires-login")
    );

    let fs: FsError = serde_json::from_value(json!({
        "code": "EACCES", "message": "refused", "denied": "quota-exceeded",
    }))
    .unwrap();
    assert_eq!(fs.denied.as_ref().map(cadre_protocol::generated::FsDenialReason::as_str), Some("quota-exceeded"));

    let span: InjectedSpan =
        serde_json::from_value(json!({ "kind": "mcp_resource", "chars": 12 })).unwrap();
    assert_eq!(span.chars, 12);
    assert_eq!(span.kind.as_str(), "mcp_resource");
}

/// `OPEN_ENUM_DEFS` is the *other* mechanism's list, and the two must not be conflated: one
/// degrades to `None`, one preserves. Emitting a `$def` under both would mean a field that
/// throws the value away referencing a type built to keep it.
#[test]
fn the_two_forward_compatibility_mechanisms_stay_disjoint() {
    for name in cadre_protocol::generated::OPEN_ENUM_DEFS {
        assert!(
            !cadre_protocol::generated::PRESERVING_ENUM_DEFS.contains(name),
            "`{name}` both degrades and preserves; it can only do one"
        );
    }
    assert!(cadre_protocol::generated::PRESERVING_ENUM_DEFS.contains(&"ToolKind"));
    assert_eq!(cadre_protocol::generated::PRESERVING_ENUM_DEFS.len(), 7);
}
