//! The claims the generated types make that no corpus vector reaches.
//!
//! `tests/conformance.rs` runs the 35-vector corpus, and every one of those vectors either
//! expects `ok=true` — in which case the types are exercised — or expects `ok=false`, in which
//! case the *validator* rejects it and the types are never asked. So nothing there measures what
//! the generated types do with input the artifact refuses, and two of this crate's design
//! decisions live exactly in that gap: discriminant dispatch, and the unknown-key policy.
//!
//! These are unit tests of the generator's output rather than of the protocol. They cover the
//! two schemas whose shape the design documentation makes a claim about, not all 299 types.

use cadre_protocol::generated::{
    AgentPtyTarget, ClientCommand, McpServerConfig, SessionAttach, SessionSummary, SpawnArgs,
    WorkspaceArchiveSettingsRequest,
};
use serde_json::json;

/// The measurement behind the generator's refusal to use `#[serde(untagged)]`.
///
/// `SessionDetach` is `{type: "session.detach", sessionId}` and `SessionAttach` is
/// `{type: "session.attach", sessionId, fromSeq?}` — so a detach frame satisfies the attach
/// struct completely: `fromSeq` is optional and, under the strip policy that covers 219 of the
/// 222 object types, the differing `type` is just another unknown key an untagged attempt would
/// ignore. `SessionAttach` comes first in `ClientCommand`'s `anyOf`, so `untagged` would resolve
/// a detach to an attach and the daemon would attach a client that asked to leave.
///
/// This test asserts the two halves separately: the arm structs really are mutually satisfiable
/// (so the hazard is real, not theoretical), and the generated dispatcher resolves the union
/// correctly anyway (so it is handled).
#[test]
fn a_narrower_command_does_not_deserialise_as_a_wider_sibling() {
    let detach = json!({"type": "session.detach", "sessionId": "s1"});

    // The hazard, demonstrated: nothing about the *shape* of a detach frame stops it parsing as
    // an attach. If this ever starts failing, `untagged` has stopped being dangerous here and the
    // generator's central design decision deserves revisiting.
    let as_attach: SessionAttach = serde_json::from_value(detach.clone())
        .expect("a detach frame satisfies SessionAttach's shape; that is the whole problem");
    assert_eq!(as_attach.session_id, "s1");
    assert_eq!(as_attach.from_seq, 0, "and it silently picks up the fromSeq default");

    // The dispatcher, which reads `type` instead of trying arms:
    match serde_json::from_value::<ClientCommand>(detach).expect("dispatches") {
        ClientCommand::SessionDetach(detach) => assert_eq!(detach.session_id, "s1"),
        other => panic!("dispatched to the wrong arm: {other:?}"),
    }
}

/// An unknown discriminant is an error, not a silently-chosen arm.
#[test]
fn an_unknown_discriminant_is_rejected() {
    let error = serde_json::from_value::<ClientCommand>(json!({"type": "session.teleport"}))
        .expect_err("no arm claims this type");
    assert!(error.to_string().contains("session.teleport"), "{error}");

    let error = serde_json::from_value::<ClientCommand>(json!({"sessionId": "s1"}))
        .expect_err("no arm of ClientCommand leaves `type` optional");
    assert!(error.to_string().contains("missing string `type`"), "{error}");
}

/// A discriminant that is present but not a string must not be read as an absent one.
///
/// `McpServerConfig` is the union where this bites: its `stdio` arm does not require `type`, so
/// it is the fallback for a value with no tag at all. Folding `"type": null` into the same
/// "no tag" case would dispatch a value *both* schema arms reject into a struct that accepts it.
/// Found by review, not by a vector — the corpus does not reach `McpServerConfig`.
#[test]
fn a_non_string_discriminant_is_rejected_rather_than_treated_as_absent() {
    let error = serde_json::from_value::<McpServerConfig>(json!({"type": null, "command": "x"}))
        .expect_err("a null tag is not an absent tag");
    assert!(error.to_string().contains("must be a string"), "{error}");

    // The genuinely untagged value still reaches the fallback arm, which is what makes the
    // distinction above worth making rather than just tightening everything.
    let config: McpServerConfig = serde_json::from_value(json!({"command": "x"})).expect("stdio");
    assert!(matches!(config, McpServerConfig::Stdio(_)));
}

/// The three unknown-key policies, on the three types that carry them.
///
/// Derived from the pair of artifacts (see `codegen::UnknownPolicy`); this is the behaviour that
/// derivation is supposed to produce, asserted end to end rather than at the policy enum.
#[test]
fn the_three_unknown_key_policies_behave_as_derived() {
    // Strict (`z.strictObject`, 2 types): reject.
    let error = serde_json::from_value::<AgentPtyTarget>(
        json!({"kind": "agent", "sessionId": "s1", "surprise": 1}),
    )
    .expect_err("AgentPtyTarget is one of the two strict types");
    assert!(error.to_string().contains("surprise"), "{error}");

    // Strip (zod's default, 219 types): accept, and *drop* — not merely tolerate. This is the
    // half of `schema/README.md` gap 4 that Rust closes and Go does not.
    let summary: SessionSummary = serde_json::from_value(json!({
        "sessionId": "s1", "machineId": "m1", "vendor": "claude", "cwd": "/w",
        "status": "running", "startedAt": "2026-01-01T00:00:00Z", "lastSeq": 0,
        "surprise": "from a newer peer",
    }))
    .expect("an unknown key must not break forward compatibility");
    let echoed = serde_json::to_value(&summary).expect("serialises");
    assert!(echoed.get("surprise").is_none(), "strip must not echo the key back out");

    // Passthrough (`z.passthrough()`, 1 type): accept, and keep.
    let args: SpawnArgs = serde_json::from_value(json!({"model": "opus", "surprise": [1, 2]}))
        .expect("SpawnArgs passes unmodelled adapter arguments through");
    assert_eq!(args.extra.get("surprise"), Some(&json!([1, 2])));
    let echoed = serde_json::to_value(&args).expect("serialises");
    assert_eq!(echoed.get("surprise"), Some(&json!([1, 2])), "passthrough must round-trip");
}

/// `.nullable().optional()` keeps absent and `null` apart, which a plain `Option` cannot.
///
/// Two sites in the artifact, one of them on a schema the corpus reaches. zod's parse output
/// distinguishes them, so a Rust peer that collapsed them would rewrite a peer's explicit `null`
/// into an absent key on the way back out.
#[test]
fn an_explicit_null_survives_a_round_trip_as_null() {
    let with_null = json!({"recoveryMode": "guardians", "orgRecoveryPublicKey": null});
    let parsed: WorkspaceArchiveSettingsRequest =
        serde_json::from_value(with_null.clone()).expect("null is allowed here");
    assert_eq!(parsed.org_recovery_public_key, Some(None));
    assert_eq!(serde_json::to_value(&parsed).expect("serialises"), with_null);

    let absent = json!({"recoveryMode": "guardians"});
    let parsed: WorkspaceArchiveSettingsRequest =
        serde_json::from_value(absent.clone()).expect("absent is allowed too");
    assert_eq!(parsed.org_recovery_public_key, None);
    assert_eq!(serde_json::to_value(&parsed).expect("serialises"), absent);
}
