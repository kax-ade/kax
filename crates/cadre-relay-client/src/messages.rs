//! The payloads this crate owns, and the ones it borrows.
//!
//! **Borrowed, never restated:** `RelayFrame`, `RoomRequest`, `SignalMessage`, `Presence`,
//! `RegistryEvent` and `KeyGrant` are `cadre_protocol::generated` types, mechanically derived
//! from the committed JSON Schema artifact. Re-declaring `RelayFrame` here would fork the single
//! source of truth into two files that drift, which is the failure the artifact exists to
//! prevent.
//!
//! **Owned here, because the artifact does not carry them:** `hello`, `ready`, `ack` and
//! `revoked` are *transport* messages of `docs/relay-ws-protocol.md`, not protocol payloads —
//! they exist only on this seam, they have no zod schema in `packages/protocol/src/relay.ts`, so
//! there is no `$def` for the generator to have produced. They are transcribed from the Go
//! relay's `internal/relay/{envelope,payloads}.go`, and which of them is *verified against a
//! running relay* is recorded per type below.

use serde::{Deserialize, Serialize};

/// The `data` of the client's opening message (§3).
///
/// One member. `protocolVersion` is deliberately **not** sent, and that is a divergence from the
/// architecture spec rather than an omission — see the crate docs' "What §8.3 says and what the
/// relay does". The relay's `DecodeHello` reads `token` by exact name and ignores everything
/// else, so sending one would be inert decoration that a reader would mistake for negotiation.
#[derive(Clone, Serialize)]
pub struct Hello<'a> {
    /// The bearer credential. The same one socket.io takes in `handshake.auth.token`, verified by
    /// the same code path.
    pub token: &'a str,
}

impl std::fmt::Debug for Hello<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hello")
            .field("token", &"<redacted>")
            .finish()
    }
}

/// The `data` of the relay's `challenge` (§3, issue #153). **Verified against the running Go
/// relay** by `tests/live_relay.rs`, which authenticates a real uplink through this exchange.
///
/// One member, and it is opaque: 32 bytes of the relay's own randomness, base64 in
/// `@cadre/crypto`'s alphabet (standard, padded), fresh per connection.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Challenge {
    /// The nonce to fold into the signed transcript. Never signed on its own — see
    /// [`possession_transcript`].
    pub nonce: String,
}

/// The `data` of a machine's `proof`: the enrolment key, and a signature over the transcript.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Proof {
    /// The machine's public key in the spelling it was enrolled with — base64, padded, exactly
    /// the string `POST /auth/challenge` is given. A different alphabet is a different string and
    /// would not match its own thumbprint at the relay.
    #[serde(rename = "publicKey")]
    pub public_key: String,
    /// The detached Ed25519 signature over [`possession_transcript`], base64.
    pub signature: String,
}

/// The bytes a machine signs to prove possession of its enrolment key.
///
/// ```text
/// "cadre-relay-pop:v1:" + <machine id> + ":" + <base64 nonce>
/// ```
///
/// Transcribed from the Go relay's `internal/relay/pop.go`, where the argument for each component
/// lives. Two of them are worth restating on this side, because they are what a client would be
/// tempted to drop:
///
/// - **The machine id is this process's own**, not something the relay sent. A daemon knows which
///   machine it is; taking it from the peer would mean signing an identity the peer chose.
/// - **The domain prefix is not decoration.** `POST /auth/challenge` makes this same key sign a
///   bare 32-byte nonce. Without a prefix, a signature produced here would be a valid answer to
///   that route, which would make any relay a signing oracle against the identity service.
#[must_use]
pub fn possession_transcript(machine_id: &str, nonce: &str) -> Vec<u8> {
    format!("cadre-relay-pop:v1:{machine_id}:{nonce}").into_bytes()
}

/// Which kind of principal the relay authenticated. It decides which messages the connection may
/// send (§4): a `user` may send `room`, a `machine` may not and is answered `{"ok":false}`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrincipalKind {
    /// A human's connection.
    User,
    /// A machine's uplink.
    Machine,
}

/// Who the relay says you are. **Verified against the running Go relay.**
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Principal {
    /// `user` or `machine`.
    pub kind: PrincipalKind,
    /// The principal id — a user id or a machine id, from the token's `sub`.
    pub id: String,
}

/// The `data` of `ready` (§3). **Verified against the running Go relay.**
///
/// The relay's own comment says `aze` is deliberately absent: the authorization epoch "is the
/// relay's business, not the client's, and a client that learned its own epoch would have one
/// more thing to get wrong on reconnect". So this struct has no field for it, and never will —
/// a client that could see the epoch would be a client that could be tempted to gate on it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Ready {
    /// The authenticated principal.
    pub principal: Principal,
}

/// The `data` of an `ack` (§5). **Verified against the running Go relay.**
///
/// `ok: false` is a **denial, not an error**: it does not close the connection, and §4.1's
/// uniform deny means a machine that does not exist and a machine you may not see produce the
/// same answer. A store outage produces it too — see [`crate::client::RelayClient::join_session`]
/// for what that costs a client that wanted to forget a denied room.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub struct Ack {
    /// The verdict.
    pub ok: bool,
}

/// The terminal `revoked` payload of §4.3.
///
/// **Transcribed from `internal/relay/payloads.go`'s `RevokedEvent` and NOT verified against a
/// running relay.** Emitting one requires the revocation watcher, which requires `cadre-api`'s
/// Postgres schema and its lifecycle outbox; the live fence in `tests/live_relay.rs` runs the
/// relay against a JSON authorization fixture with no epoch database, and the relay's own
/// startup line says `floor=NONE - revocation is not enforced`. So the *shape* here is read from
/// the Go source and the *delivery* is unproven by this crate. `client::Driver` therefore does
/// not depend on parsing it: a `revoked` envelope is terminal whether or not its payload decodes.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct RevokedEvent {
    /// The payload's own discriminator, `authorization.revoked` — the envelope carries the event
    /// name and the payload carries the domain type, as on the socket.io side.
    #[serde(rename = "type")]
    pub kind: String,
    /// `user` or `machine`.
    #[serde(rename = "principalKind")]
    pub principal_kind: String,
    /// Whose authorization was revoked.
    #[serde(rename = "principalId")]
    pub principal_id: String,
    /// The floor the relay now enforces — not the epoch the dropped connection held.
    pub epoch: i64,
    /// Why, in the relay's words.
    pub reason: String,
}

/// Build the `machine.join` request of §4.1.
#[must_use]
pub fn machine_join(machine_id: impl Into<String>) -> cadre_protocol::generated::RoomRequest {
    use cadre_protocol::generated::{MachineJoin, RoomRequest};
    RoomRequest::MachineJoin(MachineJoin {
        machine_id: machine_id.into(),
        r#type: MachineJoin::TYPE.to_owned(),
    })
}

/// Build the `session.join` request of §4.1.
#[must_use]
pub fn session_join(session_id: impl Into<String>) -> cadre_protocol::generated::RoomRequest {
    use cadre_protocol::generated::{RoomRequest, SessionJoin};
    RoomRequest::SessionJoin(SessionJoin {
        session_id: session_id.into(),
        r#type: SessionJoin::TYPE.to_owned(),
    })
}

/// Build the `session.leave` request of §4.1. Always succeeds at the relay: leaving a room you
/// are not in is a no-op, and leaving one you are in is your right.
#[must_use]
pub fn session_leave(session_id: impl Into<String>) -> cadre_protocol::generated::RoomRequest {
    use cadre_protocol::generated::{RoomRequest, SessionLeave};
    RoomRequest::SessionLeave(SessionLeave {
        session_id: session_id.into(),
        r#type: SessionLeave::TYPE.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The three room requests serialize to the members the relay reads by exact name. A wrong
    /// spelling here is a request the relay decodes as "unknown type" and denies — the failure
    /// that looks exactly like an authorization denial.
    #[test]
    fn room_requests_carry_the_relays_member_names() {
        assert_eq!(
            serde_json::to_value(machine_join("m-1")).expect("serialize"),
            serde_json::json!({"machineId": "m-1", "type": "machine.join"})
        );
        assert_eq!(
            serde_json::to_value(session_join("s-1")).expect("serialize"),
            serde_json::json!({"sessionId": "s-1", "type": "session.join"})
        );
        assert_eq!(
            serde_json::to_value(session_leave("s-1")).expect("serialize"),
            serde_json::json!({"sessionId": "s-1", "type": "session.leave"})
        );
    }

    /// `hello` is `{"token":…}` and nothing else. Asserted because an extra member here would be
    /// a credential shape the TypeScript relay does not read.
    #[test]
    fn hello_carries_only_the_token() {
        assert_eq!(
            serde_json::to_string(&Hello { token: "eyJ" }).expect("serialize"),
            r#"{"token":"eyJ"}"#
        );
    }

    /// `ready` decodes both kinds, and refuses a third. A principal kind no authorization rule
    /// was written for must not reach one — the relay refuses it too (`server.go`'s handshake).
    #[test]
    fn ready_decodes_the_two_principal_kinds() {
        let user: Ready =
            serde_json::from_str(r#"{"principal":{"kind":"user","id":"u-1"}}"#).expect("user");
        assert_eq!(
            user.principal,
            Principal {
                kind: PrincipalKind::User,
                id: "u-1".into()
            }
        );
        let machine: Ready = serde_json::from_str(r#"{"principal":{"kind":"machine","id":"m-1"}}"#)
            .expect("machine");
        assert_eq!(machine.principal.kind, PrincipalKind::Machine);
        assert!(
            serde_json::from_str::<Ready>(r#"{"principal":{"kind":"org","id":"o-1"}}"#).is_err()
        );
    }
}
