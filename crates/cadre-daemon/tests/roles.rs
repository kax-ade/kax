//! `manager.roles.test.ts` and `manager.presence.test.ts`.
//!
//! Role enforcement is the security half of §3d/§3R: an observer is read-only, and the check has to
//! be **enforceable** against relay-verified identity rather than advisory. Two properties carry
//! that here, and each has a test below: the role is resolved from the `userId` the *context*
//! carries (which the relay stamps over anything a sender claimed), and it is resolved at the moment
//! of the write, so a downgrade applies live.

mod common;

use cadre_protocol::generated::{
    ClientCommand, ClientHello, EventKind, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, Role, RoleGrant, SessionAttach, SessionDetach, SessionInput,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

const ALICE: (&str, &str) = ("u-a", "Alice");
const BOB: (&str, &str) = ("u-b", "Bob");

/// Alice (`c-a`) spawns and is therefore the owner; the spawned session is `s-1`.
async fn owned() -> Harness {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    h
}

fn attach(session_id: &str) -> ClientCommand {
    ClientCommand::SessionAttach(SessionAttach {
        r#type: SessionAttach::TYPE.to_string(),
        session_id: session_id.to_string(),
        from_seq: 0,
    })
}

fn detach(session_id: &str) -> ClientCommand {
    ClientCommand::SessionDetach(SessionDetach {
        r#type: SessionDetach::TYPE.to_string(),
        session_id: session_id.to_string(),
    })
}

fn grant(user_id: &str, role: Role) -> ClientCommand {
    ClientCommand::RoleGrant(RoleGrant {
        r#type: RoleGrant::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: user_id.to_string(),
        role,
    })
}

fn input(user_id: &str, text: &str, msg_id: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: user_id.to_string(),
        text: text.to_string(),
        client_msg_id: msg_id.to_string(),
    })
}

fn decide(request_id: &str, user_id: &str) -> ClientCommand {
    ClientCommand::PermissionDecision(PermissionDecision {
        r#type: PermissionDecision::TYPE.to_string(),
        session_id: "s-1".to_string(),
        request_id: request_id.to_string(),
        user_id: user_id.to_string(),
        decision: PermissionDecisionDecision::Allow,
        scope: PermissionDecisionScope::Once,
    })
}

fn viewer_roles(presence: &cadre_protocol::generated::Presence) -> Vec<(String, Option<Role>)> {
    presence.viewers.iter().map(|v| (v.name.clone(), v.role)).collect()
}

// ------------------------------------------------------ presence + ownership

#[tokio::test]
async fn stamps_the_spawner_as_owner_and_others_as_collaborator() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-b", Some(BOB))).await;
    assert_eq!(
        viewer_roles(h.out.presence().last().unwrap()),
        vec![
            ("Alice".to_string(), Some(Role::Owner)),
            ("Bob".to_string(), Some(Role::Collaborator)),
        ]
    );
}

#[tokio::test]
async fn applies_machine_level_default_roles_beneath_per_session_grants() {
    let h = owned().await;
    h.manager.set_default_role("u-obs", Role::Observer);
    let replies = Sink::new();
    h.manager
        .handle(input("u-obs", "nope", "m-1"), &ctx("c-obs", Some(("u-obs", "Obs")), &replies))
        .await;
    assert!(!replies.errors().is_empty(), "a machine-level observer is refused");

    // A per-session grant overrides the machine-level default.
    h.manager
        .handle(grant("u-obs", Role::Collaborator), &quiet_ctx("c-a", Some(ALICE)))
        .await;
    let after = Sink::new();
    h.manager
        .handle(input("u-obs", "now ok", "m-2"), &ctx("c-obs", Some(("u-obs", "Obs")), &after))
        .await;
    assert_eq!(after.errors(), Vec::<String>::new());
}

/// `machine_role_for` returns the share **verbatim**, absence included, because a filesystem request
/// names no session and its caller denies by default — where `effective_role`'s `collaborator`
/// fallback would be exactly the wrong answer.
#[tokio::test]
async fn machine_role_for_reports_absence_rather_than_a_default() {
    let h = owned().await;
    assert_eq!(h.manager.machine_role_for("u-nobody"), None);
    h.manager.set_default_role("u-obs", Role::Observer);
    assert_eq!(h.manager.machine_role_for("u-obs"), Some(Role::Observer));
}

/// **Revoking a machine-level role must not *promote* the user** (issue #103, the daemon half of
/// #148's S1).
///
/// Every session-scoped guard is written as `effective_role(..) == Observer`, and `effective_role`
/// falls back to `collaborator` for a user it has never heard of. So *deleting* a revoked observer's
/// entry — the obvious implementation — hands them the write access the share was denying them. The
/// entry is set to `None` instead, which short-circuits both lookups, and the per-session grants that
/// normally outrank the machine default are dropped with it.
#[tokio::test]
async fn revoking_a_machine_role_denies_rather_than_promoting_to_the_collaborator_default() {
    let h = owned().await;
    h.manager.set_default_role("u-obs", Role::Observer);
    h.manager.revoke_default_role("u-obs");

    let replies = Sink::new();
    h.manager
        .handle(input("u-obs", "nope", "m-1"), &ctx("c-obs", Some(("u-obs", "Obs")), &replies))
        .await;
    assert!(
        replies.errors().contains(&"observer role is read-only".to_string()),
        "a revoked user must not fall through to the collaborator default: {:?}",
        replies.errors()
    );
    // ...and a filesystem request, which names no session, is told there is no role at all.
    assert_eq!(h.manager.machine_role_for("u-obs"), None);
}

/// A per-session grant does not survive a revocation, in either direction.
///
/// A grant normally outranks the machine-level role, and a session's spawner is recorded as `owner`,
/// so a revocation that left the grant in place would leave the most permissive role on the machine
/// pointing at somebody who holds nothing. Lifting the revocation must not resurrect it either:
/// `role.grant`'s guard checks the *granter*, so a grant can be written while a revocation stands,
/// where it is inert — and would otherwise outrank the role the user was actually re-given.
#[tokio::test]
async fn a_revocation_drops_per_session_grants_and_lifting_it_does_not_bring_them_back() {
    let h = owned().await;
    h.manager.handle(grant("u-b", Role::Collaborator), &quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.revoke_default_role("u-b");

    let refused = Sink::new();
    h.manager.handle(input("u-b", "nope", "m-1"), &ctx("c-b", Some(BOB), &refused)).await;
    assert!(
        refused.errors().contains(&"observer role is read-only".to_string()),
        "a per-session collaborator grant outlived the revocation: {:?}",
        refused.errors()
    );

    // Re-shared as an observer. The dropped grant must not come back and re-promote them.
    h.manager.set_default_role("u-b", Role::Observer);
    let after = Sink::new();
    h.manager.handle(input("u-b", "still nope", "m-2"), &ctx("c-b", Some(BOB), &after)).await;
    assert!(
        after.errors().contains(&"observer role is read-only".to_string()),
        "lifting the revocation resurrected the grant it dropped: {:?}",
        after.errors()
    );
}

// ------------------------------------------------------------- enforcement

#[tokio::test]
async fn lets_a_default_collaborator_send() {
    let h = owned().await;
    let replies = Sink::new();
    h.manager.handle(input("u-b", "hi", "m-1"), &ctx("c-b", Some(BOB), &replies)).await;
    assert_eq!(replies.errors(), Vec::<String>::new());
}

#[tokio::test]
async fn rejects_an_observers_input_to_the_requester_only() {
    let h = owned().await;
    h.manager.handle(grant("u-b", Role::Observer), &quiet_ctx("c-a", Some(ALICE))).await;
    let replies = Sink::new();
    let broadcast_before = h.out.len();
    h.manager.handle(input("u-b", "hi", "m-2"), &ctx("c-b", Some(BOB), &replies)).await;
    assert!(!replies.errors().is_empty());
    // No user_message and no broadcast error were emitted for the rejected input.
    let after: Vec<EventKind> = h
        .out
        .since(broadcast_before)
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionEvent(s) => Some(s.event.kind),
            _ => None,
        })
        .collect();
    assert!(!after.contains(&EventKind::UserMessage));
    assert!(!after.contains(&EventKind::Error));
}

#[tokio::test]
async fn rejects_an_observers_permission_decision() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![(
            EventKind::PermissionRequest,
            serde_json::json!({ "requestId": "r-1", "tool": "Bash" }),
        )],
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.handle(grant("u-b", Role::Observer), &quiet_ctx("c-a", Some(ALICE))).await;
    let replies = Sink::new();
    h.manager.handle(decide("r-1", "u-b"), &ctx("c-b", Some(BOB), &replies)).await;
    assert!(replies.errors().contains(&"observer role is read-only".to_string()));
    assert!(
        h.out.session_events(EventKind::ApprovalResolved).is_empty(),
        "no audit entry for a refused decider"
    );
}

/// **The identity a role is checked against is the context's, not the command's.** A sender that
/// claims somebody else's `userId` in the payload is role-checked as *itself*, because the relay
/// stamps `ctx.identity` over anything the sender wrote. Without this the whole model is advisory:
/// a downgraded observer would simply send `userId: "u-a"` and write.
#[tokio::test]
async fn a_self_declared_user_id_cannot_escape_the_role_check() {
    let h = owned().await;
    h.manager.handle(grant("u-b", Role::Observer), &quiet_ctx("c-a", Some(ALICE))).await;
    let replies = Sink::new();
    // Bob's connection, Alice's id in the payload.
    h.manager.handle(input("u-a", "hi", "m-3"), &ctx("c-b", Some(BOB), &replies)).await;
    assert!(replies.errors().contains(&"observer role is read-only".to_string()));
}

// ---------------------------------------------------------------- granting

#[tokio::test]
async fn rejects_a_grant_from_a_non_owner() {
    let h = owned().await;
    let replies = Sink::new();
    let before = h.out.presence().len();
    h.manager.handle(grant("u-a", Role::Observer), &ctx("c-b", Some(BOB), &replies)).await;
    assert!(replies.errors().contains(&"only the owner may grant roles".to_string()));
    assert_eq!(h.out.presence().len(), before, "no presence re-emit");
}

#[tokio::test]
async fn an_owner_grant_re_emits_presence_with_the_new_role() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-a", Some(ALICE))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-b", Some(BOB))).await;
    h.manager.handle(grant("u-b", Role::Observer), &quiet_ctx("c-a", Some(ALICE))).await;
    assert_eq!(
        viewer_roles(h.out.presence().last().unwrap()),
        vec![
            ("Alice".to_string(), Some(Role::Owner)),
            ("Bob".to_string(), Some(Role::Observer)),
        ]
    );
}

#[tokio::test]
async fn a_grant_for_an_unknown_session_is_refused() {
    let h = owned().await;
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "nope".to_string(),
                user_id: "u-b".to_string(),
                role: Role::Observer,
            }),
            &ctx("c-a", Some(ALICE), &replies),
        )
        .await;
    assert!(replies.error_text().contains("unknown session nope"));
}

// ---------------------------------------------------------------- presence

#[tokio::test]
async fn emits_presence_with_both_viewers_when_two_connections_attach() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob")))).await;
    let last = h.out.presence().last().cloned().unwrap();
    assert_eq!(last.session_id, "s-1");
    assert_eq!(last.viewers.len(), 2);
}

#[tokio::test]
async fn de_duplicates_viewers_by_user_id_across_connections() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-2", Some(("u-1", "Alice")))).await;
    assert_eq!(h.out.presence().last().unwrap().viewers.len(), 1);
}

#[tokio::test]
async fn drops_a_viewer_on_detach() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob")))).await;
    h.manager.handle(detach("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob")))).await;
    let presence = h.out.presence().last().cloned().unwrap();
    let viewers = &presence.viewers;
    assert_eq!(viewers.len(), 1);
    assert_eq!(viewers[0].name, "Alice");
}

#[tokio::test]
async fn drops_all_of_a_connections_viewers_on_disconnect() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob")))).await;
    h.manager.on_disconnect("c-1");
    let presence = h.out.presence().last().cloned().unwrap();
    let viewers = &presence.viewers;
    assert_eq!(viewers.len(), 1);
    assert_eq!(viewers[0].name, "Bob");
}

/// The identity presence renders is a copy taken at attach time, so a rename has to be plumbed
/// through rather than read live.
#[tokio::test]
async fn re_announces_an_attached_connection_under_its_new_name_on_a_repeat_hello() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager
        .handle(
            ClientCommand::ClientHello(ClientHello {
                r#type: ClientHello::TYPE.to_string(),
                user_id: "u-1".to_string(),
                name: "Alice Cooper".to_string(),
                protocol_version: None,
                token: None,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Alice Cooper"))),
        )
        .await;
    assert_eq!(h.out.presence().last().unwrap().viewers[0].name, "Alice Cooper");
}

#[tokio::test]
async fn says_nothing_for_a_hello_that_changes_nothing_or_for_an_unattached_connection() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    let before = h.out.presence().len();
    let hello = |user: (&str, &str)| {
        ClientCommand::ClientHello(ClientHello {
            r#type: ClientHello::TYPE.to_string(),
            user_id: user.0.to_string(),
            name: user.1.to_string(),
            protocol_version: None,
            token: None,
        })
    };
    h.manager.handle(hello(("u-1", "Alice")), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager.handle(hello(("u-7", "Nobody")), &quiet_ctx("c-7", Some(("u-7", "Nobody")))).await;
    assert_eq!(h.out.presence().len(), before, "a hello arrives on every connect");
}

// --------------------------------------------------- relay viewer departure

/// A relay attach registers a daemon-side connection the daemon can never see close, so the relay
/// has to say so. Without this the viewer is a permanent ghost — and, worse, keeps the daemon
/// believing somebody is watching, which is the condition that suppresses out-of-band escalation.
const RELAY_CONN: &str = "relay:m-1:u-remote";

#[tokio::test]
async fn drops_the_relay_viewer_and_re_announces_presence() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    h.manager.handle(attach("s-1"), &quiet_ctx(RELAY_CONN, Some(("u-remote", "Remote")))).await;
    assert_eq!(h.out.presence().last().unwrap().viewers.len(), 2);
    h.manager.release_relay_viewer(RELAY_CONN, "s-1");
    let presence = h.out.presence().last().cloned().unwrap();
    let viewers = &presence.viewers;
    assert_eq!(viewers.len(), 1);
    assert_eq!(viewers[0].name, "Alice");
}

#[tokio::test]
async fn releases_the_turn_the_departing_relay_viewer_was_holding() {
    let h = owned().await;
    let remote = quiet_ctx(RELAY_CONN, Some(("u-remote", "Remote")));
    h.manager.handle(attach("s-1"), &remote).await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(cadre_protocol::generated::TurnAcquire {
                r#type: cadre_protocol::generated::TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &remote,
        )
        .await;
    assert!(h.out.turns().last().unwrap().holder.is_some());
    h.manager.release_relay_viewer(RELAY_CONN, "s-1");
    assert!(h.out.turns().last().unwrap().holder.is_none());
}

#[tokio::test]
async fn ignores_a_departure_for_a_session_the_connection_was_not_attached_to() {
    let h = owned().await;
    h.manager.handle(attach("s-1"), &quiet_ctx(RELAY_CONN, Some(("u-remote", "Remote")))).await;
    let before = h.out.presence().len();
    h.manager.release_relay_viewer(RELAY_CONN, "other");
    assert_eq!(h.out.presence().len(), before);
    assert_eq!(h.out.presence().last().unwrap().viewers.len(), 1);
}

// ------------------------------------------------------------- attribution

#[tokio::test]
async fn emits_a_user_message_using_the_context_identity() {
    let h = owned().await;
    h.manager.handle(input("u-1", "hi", "m-1"), &quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    let event = h.out.session_events(EventKind::UserMessage).pop().unwrap();
    assert_eq!(
        event.event.data.unwrap(),
        serde_json::json!({ "userId": "u-1", "name": "Alice", "text": "hi" })
    );
}

/// One helper for every command, because attribution that varies by command type is attribution
/// nobody can reason about. The command's own `userId` is the fallback only when the connection
/// never identified itself.
#[tokio::test]
async fn falls_back_to_the_command_user_id_as_the_name_when_no_identity_is_present() {
    let h = owned().await;
    h.manager.handle(input("u-9", "yo", "m-2"), &quiet_ctx("c-9", None)).await;
    let event = h.out.session_events(EventKind::UserMessage).pop().unwrap();
    assert_eq!(
        event.event.data.unwrap(),
        serde_json::json!({ "userId": "u-9", "name": "u-9", "text": "yo" })
    );
}
