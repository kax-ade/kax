//! Who may do what to a plain shell terminal — the port of
//! `packages/daemon/src/shell/authorizer.ts`.
//!
//! # The threat model, stated before the controls
//!
//! Two controls that look obvious are **unenforceable**, and saying so is what keeps the rest
//! honest:
//!
//! - *"Only a human's connection may open a shell."* On product launches (`CADRE_SANDBOX=on`),
//!   `cadre-process::sandbox` runs agent children inside an OS sandbox (Anthropic Sandbox Runtime
//!   on macOS/Linux; AppContainer + WFP + ConPTY on Windows) with `~/.cadre` in `deny_read`, so a
//!   sandboxed agent cannot read `daemon.lock` or `~/.cadre/accounts/`. When `CADRE_SANDBOX=off`
//!   (local diagnostic escape hatch) or for unsandboxed processes running as the same OS user, the
//!   agent shares the OS principal with `cadred` and can read the lock and open its own loopback
//!   connection claiming to be the UI. A client-supplied "I am a human" field is still decoration;
//!   this authorizer does not rely on it.
//! - *"The agent's only route to the machine is a tool call the daemon can gate."* `PreToolUse` is
//!   a policy integration, not a sandbox (the OS sandbox in `cadre-process::sandbox` is the
//!   process boundary; `PreToolUse` gates tool calls on top of it).
//!
//! So the honest position: **against a same-user adversary a shell adds no capability** — an owner
//! who can approve a `Bash` call already has arbitrary code execution on that host. **A shell is a
//! real escalation for a _collaborator_**, and that is who these controls are for. They live here,
//! in the daemon, where a client cannot argue with them.
//!
//! # What is actually checked
//!
//! Three independent facts, and the independence is the point:
//!
//! 1. **A principal.** Operations are owned by an authenticated identity, not by a connection: a
//!    connection is ephemeral, panels are hidden rather than closed, and a terminal must survive a
//!    reload.
//! 2. **A role.** From the daemon's own share table, not from the shape of the connection.
//! 3. **Locality**, verified by the server that accepted the socket. "Owns the machine" conflates
//!    role and locality — a **remote connection can authenticate as the owner** — so increment one
//!    requires an owner-role principal *and* a server-verified local transport, and a remote owner
//!    is refused over direct WebSocket, relay and WebRTC alike.
//!
//! Remote shells are increment two. They need the key lifecycle §2 names — sessionless membership,
//! replay authorization and revocation — not a flag flip, which is why locality is refused here
//! rather than made configurable.
//!
//! # The one shape that changes in the port
//!
//! `ShellRequester.local` is `local?: boolean` in the TypeScript, where **absent means not local**.
//! Here it is a plain `bool`. That is not a loosening: there is no third state, and
//! [`cadre_transport::ReplyContext::local`] already collapses the same optionality for the same
//! reason. What matters is that the default is `false`, so a transport added later is refused a
//! locality-gated capability by omission rather than admitted by it — which is what
//! [`ShellRequester::remote`] exists to make easy to write in a test.

use std::sync::Arc;

use cadre_protocol::generated::Role;
use cadre_transport::CallerIdentity;

/// Why a shell operation was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShellDenialReason {
    NoIdentity,
    NotLocal,
    Role,
    NotOwner,
    Elevated,
}

impl ShellDenialReason {
    /// Refusal text, **fixed per reason**.
    ///
    /// Fixed rather than composed, so a refusal never reports whether the object it named exists.
    /// A caller learning "no such terminal" versus "not yours" from the wording is an enumeration
    /// oracle over other people's terminals.
    #[must_use]
    pub fn message(self) -> &'static str {
        match self {
            Self::NoIdentity => "a terminal needs an identified caller; send client.hello first",
            Self::NotLocal => {
                "terminals are local-only in this release: this connection did not come from this machine"
            }
            Self::Role => "this caller's role does not permit a terminal on this machine",
            Self::NotOwner => "no such terminal",
            Self::Elevated => "cadred is running elevated, so it will not open a terminal",
        }
    }

    /// The discriminant as the TypeScript spells it, for logs and for tests that assert on it.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoIdentity => "no-identity",
            Self::NotLocal => "not-local",
            Self::Role => "role",
            Self::NotOwner => "not-owner",
            Self::Elevated => "elevated",
        }
    }
}

/// What the authorizer knows about a caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShellRequester {
    pub connection_id: String,
    pub identity: Option<CallerIdentity>,
    /// **Server-verified.** False means "this server did not confirm the peer is on this machine",
    /// which is what every relay and WebRTC channel answers.
    pub local: bool,
}

impl ShellRequester {
    /// A local connection with an asserted identity — the ordinary case.
    #[must_use]
    pub fn local(connection_id: impl Into<String>, user_id: impl Into<String>) -> Self {
        Self {
            connection_id: connection_id.into(),
            identity: Some(CallerIdentity {
                user_id: user_id.into(),
                name: String::from("test"),
            }),
            local: true,
        }
    }

    /// The same principal arriving from somewhere else. Named because "the owner, remotely" is the
    /// case the locality check exists for and the one a test must be able to write in one line.
    #[must_use]
    pub fn remote(connection_id: impl Into<String>, user_id: impl Into<String>) -> Self {
        Self {
            local: false,
            ..Self::local(connection_id, user_id)
        }
    }

    /// The principal this requester is, if it named one.
    #[must_use]
    pub fn principal(&self) -> Option<&str> {
        self.identity.as_ref().map(|i| i.user_id.as_str())
    }
}

/// This principal's role on this machine.
///
/// Deliberately a *different question* from locality, and answered from a different source: the
/// daemon's share table plus the connection namespace, versus the accepted socket's peer address.
/// Two checks that read one fact are one check wearing a disguise.
pub type ShellRoleResolver = Arc<dyn Fn(&ShellRequester) -> Option<Role> + Send + Sync>;

/// Is `cadred` itself running elevated? See [`cadre_adapter::is_elevated`].
pub type ElevationProbe = Arc<dyn Fn() -> bool + Send + Sync>;

/// The two questions the authorizer cannot answer for itself.
#[derive(Clone)]
pub struct ShellAuthorizerDeps {
    pub role_for: ShellRoleResolver,
    pub is_elevated: ElevationProbe,
}

impl std::fmt::Debug for ShellAuthorizerDeps {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShellAuthorizerDeps")
            .finish_non_exhaustive()
    }
}

/// Allowed, with the principal the operation belongs to — or refused, with why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShellDecision {
    Allowed { principal: String },
    Denied { reason: ShellDenialReason },
}

impl ShellDecision {
    #[must_use]
    pub fn principal(&self) -> Option<&str> {
        match self {
            Self::Allowed { principal } => Some(principal),
            Self::Denied { .. } => None,
        }
    }

    #[must_use]
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed { .. })
    }
}

/// May this caller touch shell terminals at all?
///
/// **Consulted by every operation, not only `open`** (§4). Refusing `shell.open` while leaving
/// `list`, `attach`, `input`, `resize`, `snapshot` or `close` reachable *is* the approval bypass
/// this feature was meant to prevent: an agent lists an existing terminal and writes to it. Output
/// delivery consults it too, because omitting a terminal from a client's UI is not a boundary.
///
/// The order of the checks is chosen for what a refusal reveals. Elevation is a property of this
/// daemon and is safe to state to anyone; identity and locality are properties of the caller's own
/// connection, which it already knows; the role is the only one that says anything about this
/// machine's configuration, so it comes last.
#[must_use]
pub fn authorize_shell(requester: &ShellRequester, deps: &ShellAuthorizerDeps) -> ShellDecision {
    if (deps.is_elevated)() {
        return ShellDecision::Denied {
            reason: ShellDenialReason::Elevated,
        };
    }
    // An anonymous caller cannot own anything, and ownership is the whole basis of every later
    // check. This is not "authentication" in a strong sense — the id is asserted on a direct
    // connection — but an *absent* id would make every terminal on the machine belong to the same
    // nobody. An empty string is the same absence wearing a value's clothes.
    let Some(principal) = requester.principal().filter(|id| !id.is_empty()) else {
        return ShellDecision::Denied {
            reason: ShellDenialReason::NoIdentity,
        };
    };
    if !requester.local {
        return ShellDecision::Denied {
            reason: ShellDenialReason::NotLocal,
        };
    }
    // `collaborator` is deliberately not enough. §4: a shell is a real escalation *for a
    // collaborator*, which is precisely who must not have one.
    if (deps.role_for)(requester) != Some(Role::Owner) {
        return ShellDecision::Denied {
            reason: ShellDenialReason::Role,
        };
    }
    ShellDecision::Allowed {
        principal: principal.to_string(),
    }
}

/// Does this authorized principal own this particular terminal?
///
/// Separate from [`authorize_shell`] because they answer different questions and both are
/// required: the first says this caller may have terminals, the second says this caller may have
/// *that* one. Collapsing them would let one owner-role principal reach another's terminal, and a
/// terminal id is not an authorization check however random it is.
#[must_use]
pub fn owns_terminal(principal: &str, owner_user_id: &str) -> bool {
    owner_user_id == principal
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deps(role: Option<Role>, elevated: bool) -> ShellAuthorizerDeps {
        ShellAuthorizerDeps {
            role_for: Arc::new(move |_| role),
            is_elevated: Arc::new(move || elevated),
        }
    }

    #[test]
    fn a_local_owner_is_allowed_and_carries_its_principal() {
        let decision = authorize_shell(
            &ShellRequester::local("c1", "u-owner"),
            &deps(Some(Role::Owner), false),
        );
        assert_eq!(
            decision,
            ShellDecision::Allowed {
                principal: "u-owner".to_string()
            }
        );
    }

    #[test]
    fn a_collaborator_is_refused_because_a_shell_is_an_escalation_for_exactly_that_role() {
        let decision = authorize_shell(
            &ShellRequester::local("c1", "u-collab"),
            &deps(Some(Role::Collaborator), false),
        );
        assert_eq!(
            decision,
            ShellDecision::Denied {
                reason: ShellDenialReason::Role
            }
        );
        // …and an observer, and a principal with no grant at all.
        for role in [Some(Role::Observer), None] {
            assert_eq!(
                authorize_shell(&ShellRequester::local("c1", "u"), &deps(role, false)),
                ShellDecision::Denied {
                    reason: ShellDenialReason::Role
                }
            );
        }
    }

    #[test]
    fn the_owner_arriving_remotely_is_refused_because_role_is_not_locality() {
        // The case the whole `local` field exists for: a relay principal *can* authenticate as the
        // owner of this machine, so an owner-role check alone would open a remote shell.
        let decision = authorize_shell(
            &ShellRequester::remote("relay:m1:u-owner", "u-owner"),
            &deps(Some(Role::Owner), false),
        );
        assert_eq!(
            decision,
            ShellDecision::Denied {
                reason: ShellDenialReason::NotLocal
            }
        );
    }

    #[test]
    fn an_anonymous_caller_and_an_empty_user_id_are_the_same_refusal() {
        let anonymous = ShellRequester {
            connection_id: "c1".to_string(),
            identity: None,
            local: true,
        };
        assert_eq!(
            authorize_shell(&anonymous, &deps(Some(Role::Owner), false)),
            ShellDecision::Denied {
                reason: ShellDenialReason::NoIdentity
            }
        );
        // An empty id would otherwise make every terminal on the machine belong to one nobody, and
        // `owns_terminal("", "")` would then be true for every caller that sent no name.
        let empty = ShellRequester {
            identity: Some(CallerIdentity {
                user_id: String::new(),
                name: "x".to_string(),
            }),
            ..anonymous
        };
        assert_eq!(
            authorize_shell(&empty, &deps(Some(Role::Owner), false)),
            ShellDecision::Denied {
                reason: ShellDenialReason::NoIdentity
            }
        );
    }

    #[test]
    fn elevation_is_checked_first_because_it_is_the_only_reason_safe_to_state_to_anyone() {
        // A caller that is *also* anonymous, remote and unroled still hears "elevated": that is the
        // ordering decision, and it is deliberate — elevation is a property of this daemon, while
        // the other three describe the caller's own connection or this machine's share table.
        let nobody = ShellRequester {
            connection_id: "c1".to_string(),
            identity: None,
            local: false,
        };
        assert_eq!(
            authorize_shell(&nobody, &deps(None, true)),
            ShellDecision::Denied {
                reason: ShellDenialReason::Elevated
            }
        );
    }

    #[test]
    fn a_missing_terminal_and_someone_elses_terminal_produce_the_identical_message() {
        // The enumeration oracle §4 forbids: if the two answers differed, a caller could learn
        // which terminal ids exist on this machine by watching which refusals it gets.
        assert!(!owns_terminal("u-a", "u-b"));
        assert!(owns_terminal("u-a", "u-a"));
        assert_eq!(ShellDenialReason::NotOwner.message(), "no such terminal");
    }

    #[test]
    fn every_denial_reason_has_its_own_text_and_none_of_them_names_an_object() {
        let reasons = [
            ShellDenialReason::NoIdentity,
            ShellDenialReason::NotLocal,
            ShellDenialReason::Role,
            ShellDenialReason::NotOwner,
            ShellDenialReason::Elevated,
        ];
        let mut seen: Vec<&str> = reasons.iter().map(|r| r.message()).collect();
        seen.sort_unstable();
        seen.dedup();
        assert_eq!(seen.len(), reasons.len(), "two reasons share one message");
        // No refusal may interpolate an id, a path or a principal: that is what makes them safe to
        // send to a caller that has proved nothing.
        for reason in reasons {
            assert!(
                !reason.message().contains('{') && !reason.message().contains("u-"),
                "{} composes its message",
                reason.as_str()
            );
        }
    }
}
