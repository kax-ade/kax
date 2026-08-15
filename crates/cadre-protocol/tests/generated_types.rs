//! The claims the generated types make that no corpus vector reaches.
//!
//! `tests/conformance.rs` runs the 35-vector corpus, and every one of those vectors either
//! expects `ok=true` — in which case the types are exercised — or expects `ok=false`, in which
//! case the *validator* rejects it and the types are never asked. So nothing there measures what
//! the generated types do with input the artifact refuses, and two of this crate's design
//! decisions live exactly in that gap: discriminant dispatch, and the unknown-key policy.
//!
//! These are unit tests of the generator's output rather than of the protocol, and they cover the
//! claims rather than the types — dispatch (including inside an array), the three unknown-key
//! policies, and all four cells of the presence x nullness matrix. The corpus reaches 5 of 279
//! `$defs`; that is not going to change here, but the *representations* those 279 share can be
//! asserted on one type each, which is what this file does.

use cadre_protocol::generated::{
    AgentPtyTarget, ArchiveContentsResponse, ArchiveUnwrapMaterial, ClientCommand, McpServerConfig,
    SessionAttach, SessionEventEvent, SessionSummary, SpawnArgs, Turn, WorkspaceArchiveSettingsRequest,
};
use serde_json::json;

/// A `SessionSummary` with every required field, so a test can vary one optional field.
fn session_summary(extra: &serde_json::Value) -> serde_json::Value {
    let mut base = json!({
        "sessionId": "s1", "machineId": "m1", "vendor": "claude", "cwd": "/w",
        "status": "running", "startedAt": "2026-01-01T00:00:00Z", "lastSeq": 0,
    });
    let (Some(base_map), Some(extra_map)) = (base.as_object_mut(), extra.as_object()) else {
        panic!("both must be objects");
    };
    for (key, value) in extra_map {
        base_map.insert(key.clone(), value.clone());
    }
    base
}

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

/// An optional field that is **not** nullable rejects an explicit `null`, as zod does.
///
/// This is the fourth cell of the presence x nullness matrix and the last one to be closed. The
/// other three each needed help (`required_nullable`, `nullable_optional`, plain `T`); this one
/// looked like it needed none, because `Option<T>` is the obvious mapping — but serde reads
/// `{"model": null}` into `None` and `skip_serializing_if` then omits the key, so a Rust peer
/// accepted a message both zod and the artifact reject and echoed it back in a shape the
/// TypeScript would never have produced.
///
/// "Validate first" does not contain it: `jsonschema` is a dev-dependency here, so a consumer of
/// this crate has no validator to run *from this crate* and will reach for `from_value` directly.
/// The type already refuses `{"model": 7}`; refusing `null` costs one `deserialize_with` and
/// makes the whole matrix say the same thing.
#[test]
fn an_optional_non_nullable_field_rejects_an_explicit_null() {
    let error = serde_json::from_value::<SessionSummary>(session_summary(&json!({"model": null})))
        .expect_err("`model` is optional but not nullable, so a present null is not a value");
    assert!(error.to_string().contains("null"), "{error}");

    // Absent and present are both still fine, and absent stays absent on the way out.
    let absent: SessionSummary =
        serde_json::from_value(session_summary(&json!({}))).expect("optional means omittable");
    assert_eq!(absent.model, None);
    assert!(
        serde_json::to_value(&absent).expect("serialises").get("model").is_none(),
        "an absent optional must not materialise as null"
    );

    let present: SessionSummary =
        serde_json::from_value(session_summary(&json!({"model": "opus"}))).expect("a value");
    assert_eq!(present.model.as_deref(), Some("opus"));
    assert_eq!(
        serde_json::to_value(&present).expect("serialises").get("model"),
        Some(&json!("opus"))
    );

    // The exception the same rule produces, and the reason it is a rule rather than a blanket
    // "reject null": the two `z.unknown()` sites accept `null` because their schema is `{}`, so
    // for them `null` is a value and survives the round trip instead of being dropped.
    let event: SessionEventEvent = serde_json::from_value(json!({"kind": "assistant_text", "data": null}))
        .expect("`{}` is z.unknown(), and null is one of the things it is");
    assert_eq!(event.data, Some(json!(null)));
    assert_eq!(
        serde_json::to_value(&event).expect("serialises"),
        json!({"kind": "assistant_text", "data": null})
    );
}

/// A required-and-nullable field: `null` is a value, absence is a protocol error.
///
/// `Turn.holder` and `Turn.expiresAt` are the pair `serde_support::required_nullable` exists for
/// — "nobody holds the turn" is a statement, and a peer that omits `holder` is not making it. No
/// corpus vector reaches `Turn`, so without this the helper's effect on a real generated type is
/// asserted nowhere.
#[test]
fn a_required_nullable_field_distinguishes_null_from_absent() {
    let with_null = json!({
        "type": "turn", "sessionId": "s1", "holder": null, "expiresAt": null,
    });
    let parsed: Turn = serde_json::from_value(with_null.clone()).expect("null is a valid holder");
    assert_eq!(parsed.holder, None);
    assert_eq!(parsed.expires_at, None);
    assert_eq!(
        serde_json::to_value(&parsed).expect("serialises"),
        with_null,
        "null must round-trip as null, not vanish"
    );

    // Only `holder` omitted, so the reported field is unambiguous — serde names the first
    // missing one and the generated fields are in the artifact's (sorted) key order.
    let error = serde_json::from_value::<Turn>(json!({
        "type": "turn", "sessionId": "s1", "expiresAt": null,
    }))
    .expect_err("omitting `holder` is not the same as holding nothing");
    assert!(error.to_string().contains("holder"), "{error}");

    let held: Turn = serde_json::from_value(json!({
        "type": "turn", "sessionId": "s1",
        "holder": {"userId": "u1", "name": "Ada"}, "expiresAt": "2026-01-01T00:00:00Z",
    }))
    .expect("a real holder");
    assert_eq!(held.holder.expect("present").user_id, "u1");
}

/// A `Vec` of a union dispatches every element, not just the first.
///
/// `ArchiveContentsResponse.unwraps` is the artifact's one array-of-union, and the generated
/// `Vec<T>` gets its element type's hand-rolled `Deserialize`. Worth pinning because the
/// dispatcher is emitted per union rather than per use site: a union that only ever appears
/// inside an array would otherwise have its dispatch asserted nowhere.
#[test]
fn an_array_of_unions_dispatches_every_element() {
    let material = |kind: &str| {
        json!({"kind": kind, "boxed": "b", "nonce": "n", "senderPublicKey": "pk", "keyId": 1})
    };
    let response = |unwraps: serde_json::Value| {
        json!({
            "archive": {
                "id": "a1", "sessionId": "s1", "workspaceId": "w1", "ownerUserId": "u1",
                "vendor": "claude", "status": "active", "chunkCount": 0.0, "totalBytes": 0.0,
                "createdAt": 0.0, "updatedAt": 0.0,
                "ownerRecoveryPublicKey": null, "orgRecoveryPublicKey": null,
            },
            "chunks": [], "unwraps": unwraps, "urlTtlSeconds": 60.0,
        })
    };

    let parsed: ArchiveContentsResponse =
        serde_json::from_value(response(json!([material("owner"), material("grant"), material("org")])))
            .expect("three arms, three elements");
    assert!(matches!(parsed.unwraps[0], ArchiveUnwrapMaterial::ArchiveUnwrapOwner(_)));
    assert!(matches!(parsed.unwraps[1], ArchiveUnwrapMaterial::ArchiveUnwrapGrant(_)));
    assert!(matches!(parsed.unwraps[2], ArchiveUnwrapMaterial::ArchiveUnwrapOrg(_)));

    // And a bad tag inside the array is an error for the whole array, not a dropped element.
    let error = serde_json::from_value::<ArchiveContentsResponse>(response(json!([
        material("owner"),
        material("guardian")
    ])))
    .expect_err("`guardian` is not an arm");
    assert!(error.to_string().contains("guardian"), "{error}");
}
