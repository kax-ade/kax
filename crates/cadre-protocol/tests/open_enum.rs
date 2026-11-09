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
    assert_eq!(
        serde_json::from_value::<ToolKind>(json!("read")).unwrap(),
        ToolKind::Read
    );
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
    assert_eq!(kind, ToolKind::from("sandbox_exec".to_owned()));
    assert!(!kind.is_known());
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

/// The artifact says `minLength: 1` and so must the type.
///
/// An independent review found the first version accepting `""` as `Unknown("")` while zod and
/// both artifacts rejected it — making Rust the only peer that took it, and erasing the
/// difference between "the peer sent nothing" and "the peer sent a member we do not know".
#[test]
fn an_empty_member_is_refused_the_way_the_artifact_refuses_it() {
    assert!(serde_json::from_value::<ToolKind>(json!("")).is_err());
    assert!(serde_json::from_value::<PlanEntryStatus>(json!("")).is_err());
    // And it costs the enclosing message, exactly as an ill-typed value does — `""` is not a
    // member, so there is nothing to preserve.
    assert!(serde_json::from_value::<ToolCallData>(json!({
        "toolCallId": "t1", "name": "Bash", "kind": "",
    }))
    .is_err());
}

/// An `Unknown` cannot hold a member that also has a variant, so there is exactly one
/// representation of every value and the derived `PartialEq`/`Hash`/`Ord` are sound.
///
/// The first version was `Unknown(String)`, which let a caller build
/// `ToolKind::Unknown("read".into())` — serialising identically to `ToolKind::Read`, comparing
/// unequal to it, and taking the wrong branch in every `match`. The payload's field is now
/// private, so the line below does not compile outside this crate; what is testable from here
/// is that the decoding path never produces one.
#[test]
fn an_unknown_never_holds_a_member_that_has_a_variant() {
    for member in ToolKind::KNOWN {
        let decoded: ToolKind = serde_json::from_value(json!(member)).unwrap();
        assert!(decoded.is_known(), "`{member}` decoded as Unknown");
        assert_eq!(ToolKind::from((*member).to_owned()), decoded);
    }
    // The converse: a member with no variant is always `Unknown`, never silently matched to a
    // near neighbour.
    assert!(!ToolKind::from("reads".to_owned()).is_known());
    assert!(
        !ToolKind::from("Read".to_owned()).is_known(),
        "matching is case-sensitive"
    );
}

#[test]
fn the_known_members_are_reachable_as_data() {
    assert!(ToolKind::KNOWN.contains(&"switch_mode"));
    assert_eq!(ToolKind::KNOWN.len(), 10);
    assert_eq!(
        ToolCallStatus::KNOWN,
        &["pending", "in_progress", "completed", "failed"]
    );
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
    assert_eq!(call.kind, Some(ToolKind::from("sandbox_exec".to_owned())));
    assert_eq!(call.status, Some(ToolCallStatus::from("queued".to_owned())));

    let entry: PlanEntry = serde_json::from_value(json!({
        "content": "port the shell subsystem", "priority": "urgent", "status": "blocked",
    }))
    .unwrap();
    assert_eq!(entry.content, "port the shell subsystem");
    assert_eq!(entry.priority, PlanEntryPriority::from("urgent".to_owned()));

    let error: SessionErrorData = serde_json::from_value(json!({
        "message": "refused", "denied": "vendor-requires-login",
    }))
    .unwrap();
    assert_eq!(error.message, "refused");
    assert_eq!(
        error
            .denied
            .as_ref()
            .map(cadre_protocol::generated::ModeRefusalReason::as_str),
        Some("vendor-requires-login")
    );

    let fs: FsError = serde_json::from_value(json!({
        "code": "EACCES", "message": "refused", "denied": "quota-exceeded",
    }))
    .unwrap();
    assert_eq!(
        fs.denied
            .as_ref()
            .map(cadre_protocol::generated::FsDenialReason::as_str),
        Some("quota-exceeded")
    );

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
    // 7 at #231, plus `SessionActivityState` and `StopReason` from §3b's lifecycle, plus
    // `PermissionWithdrawalCause`, opened when `cancelled` made it the fourth member of a list
    // authored as three, plus `ModelHarvestOutcome` — authored open from the start, because a sixth
    // way for a model harvest to fail is a certainty and an older peer must not choke on it, plus
    // `ProviderAuthMode` — three ways to authenticate a vendor today, and a fourth would otherwise
    // make a newer daemon's whole `machine.providers.result` unparseable to an older client, plus
    // `SearchAuthor` and `SearchHas` from `session.search` — the author classes a person filters by
    // and the payload shapes `has:` names, both of which are lists that grow, and a hit carrying a
    // member an older client has never heard of must still render as a hit, plus the four the
    // automation engine adds: `GoalStatus` and `LoopStatus` because a vendor-sourced row carries
    // whatever state that vendor invented next, `AutomationSource` because an unknown source must
    // survive to be rendered read-only rather than vanish into `None` and be mistaken for one CADRE
    // owns, and `AutomationOrigin` because a turn nobody typed must still say *something* about
    // where it came from even when the reader predates the reason, plus the two the MCP roster
    // adds: `McpServerStatus` because a vendor's next connection state must degrade to unknown
    // rather than fail the whole roster, and `McpServerOrigin` for the same reason as
    // `AutomationSource` — an origin nobody recognises still has to render, plus
    // `SlashCommandRefusal`, because a client that cannot name why a command is unavailable can
    // still report *that* it is, and greying a row for an unspoken reason beats failing to parse
    // the advertisement it arrived in. (Its neighbour `SlashCommandSource` is deliberately
    // **closed** and so is not counted here: an unknown source has no safe reading — guessing
    // forwards a CADRE command to the agent as text, or refuses one the agent would have run.)
    //
    // And `PermissionMode`, which is the one on this list whose openness is a *security* argument
    // rather than a compatibility one: `catch`-degrading an unknown mode to `ask` would have an
    // older client draw "every request goes to a person" over a session where that is false, so the
    // string is kept and `permission_mode_grants_all` is what refuses to act on it.
    // Plus `AgentQuestionKind`, whose openness is the extension point for questions that are
    // not choices: `text`, `number` and `boolean` — what an MCP `elicitation/create` form needs —
    // become addable without a breaking change, and a client meeting one degrades to
    // "answer in the notes, or skip" rather than discarding a question and leaving a session
    // blocked with nothing on screen to explain why.
    //
    // 24 since `ProviderProbeState`, and its openness is the compatibility argument at its sharpest
    // because a client *acts* on this one: the value decides whether a vendor can be selected in a
    // new chat. A closed enum meeting a newer daemon's fifth state would fail the parse and take the
    // whole `machine.providers.result` with it — every vendor's configuration, on a page whose job
    // is to fix exactly that. Open, an unreadable verdict degrades to "no usable verdict", which
    // `vendorSelectable` treats as the daemon having said nothing and leaves the vendor selectable.
    //
    // 26 with `ProviderExecutableMethod` and `ProviderExecutableState`, for the same argument one
    // section up the same page: a closed enum meeting a newer daemon's method or verdict would fail
    // the whole providers frame, so an older client could not even see the setting it was meant to
    // fix. Open, an unknown method renders as its own word and an unknown verdict hides nothing.
    //
    // 27 with `SessionSpawnSource` (#977): vendors add entry points faster than the list grows, and
    // a newer daemon's answer is still a word worth showing on the session card. Its reader must
    // never *hide* an unknown one, which `SessionSpawnSource::is_automated` guarantees.
    //
    // 28 with `PromptEnhanceErrorCode` (#1001): a newer daemon's reason for a failed enhancement
    // must reach an older composer as a word it can show, not fail the whole result frame.
    //
    // 29 with `SubagentStatus` (#1034): a newer daemon's state for a subagent must degrade to a
    // word the agent list can show, not fail the snapshot that carries its tokens and activity.
    //
    // 30 with `PluginUnreadableReason`: why a package could not be read rides a plugin roster, and a
    // closed enum meeting a newer daemon's category would fail `MachinePluginBroken`, then the
    // `broken` array, then the whole `machine.plugins.result` -- every plugin on the machine gone
    // from the Store over one word, which is the defect the per-entry roster read exists to undo.
    //
    // 31 with `ModelOrigin`: which side of the vendor listed a model in a refresh. One row on a
    // machine's hello, and a closed enum meeting a newer daemon's third source would fail the hello
    // and drop the machine's whole row; open, an unknown origin is a word with no tag.
    //
    // 32 with `ProviderDriverKind` (Stage 4, provider registry): a descriptor rides each row of
    // `machine.providers.result`, and a driver kind a newer daemon adds (a worker, an archive
    // reader) must reach an older client as a word rather than fail every vendor's configuration.
    //
    // 33 with `FsNativeAction` (#1378): `fs.openNative`'s verb. A newer client's third verb must
    // reach an older daemon as a word it refuses with `EINVAL`, not as a command it cannot parse and
    // drops, which would leave the client waiting out its deadline.
    //
    // 35 with `FolderCaution` and `FolderRefusal` (#1382): a folder's verdict rides one entry of
    // `project.vetFolders.result`, and a reason a newer daemon adds must reach an older import page
    // as "not ticked" / "not offered" rather than fail the result and leave every folder unvetted.
    //
    // 38 with `ConfigEditAction`, `ConfigEditTarget` and `EnvironmentIssueKind` (#1380): a newer
    // daemon's issue or edit must reach an older Home as "a problem it cannot fix from here" rather
    // than as a result that fails to parse and leaves the environment check empty.
    assert_eq!(cadre_protocol::generated::PRESERVING_ENUM_DEFS.len(), 38);
}
