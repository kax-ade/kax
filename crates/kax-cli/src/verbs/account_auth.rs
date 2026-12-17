//! Which account a relay verb acts as, and what to say when the relay refuses it (#203 §A, §F).
//!
//! Every relay verb answers two questions before it does anything: *which* of this machine's
//! accounts it is (`--account`, else the active one), and whether the relay will still let that
//! account in. Both used to be answered in each verb, and the second was answered badly: a device
//! the relay had revoked surfaced as `relay POST /auth/verify failed: 403`, which tells nobody that
//! the fix is to sign in again.
//!
//! # Exit codes
//!
//! Every refusal here exits **1**, the code every relay verb already used for "could not act".
//! What distinguishes them is the message, which names the account and the relay:
//!
//! | case | message starts |
//! |---|---|
//! | nothing signed in | `error: not logged in` |
//! | several accounts, no pointer, no `--account` | `error: the active account <unset> is no longer on this machine` |
//! | the pointer names a signed-out account | `error: the active account <id> has been signed out` |
//! | `--account` names a signed-out account | `error: account <id> has been signed out on this machine` |
//! | `--account` names no account | `error: this machine holds no account <id>` |
//! | the relay revoked this account's device | `error: account <id> was revoked on this device by <relay>` |
//! | the relay suspended the account | `error: account <id> is suspended on <relay>` |
//!
//! # Known limit: revocation between sign-ins
//!
//! The table covers initial authentication. A separate transport sign-in for `attach`,
//! `spawn --machine` or `ps` can identify a refusal without naming the account and relay.
//! `ps` can still exit 0 when a machine never answers.
//!
//! # Resolved once
//!
//! [`resolve_for_verb`] is called once per invocation and its [`kaxd::paths::Account`] is then
//! threaded through the verb. Nothing below re-reads `active-account.json`, so the desktop app
//! switching accounts while `kax ps` is running does not move `ps` to the other account halfway.

use std::sync::Arc;

use kax_archive::HttpTransport;
use kax_forwarder::rest::{RelayRest, RelayRestError};
use kaxd::paths::{Account, AccountRefusal};

use super::NOT_LOGGED_IN;

/// Resolve the account a verb acts as, printing the refusal when there is none.
///
/// `Err` carries the exit code, so a verb's first lines are
/// `let user = match resolve_for_verb(..) { Ok(u) => u, Err(code) => return code };`.
pub(crate) fn resolve_for_verb(
    account: Option<&str>,
    relay_url_override: Option<&str>,
) -> Result<Account, u8> {
    let config_dir = kaxd::paths::default_config_dir();
    match kaxd::paths::resolve_named_account(&config_dir, account, relay_url_override) {
        Ok(account) => Ok(account),
        // `NotSignedIn` keeps the TypeScript's exact one line -- see `NOT_LOGGED_IN`.
        Err(AccountRefusal::NotSignedIn) => {
            eprintln!("{NOT_LOGGED_IN}");
            Err(1)
        }
        Err(refusal) => {
            eprintln!("{refusal}");
            Err(1)
        }
    }
}

/// Why a relay would not mint a token for an account.
#[derive(Debug)]
pub(crate) enum AccountAuthError {
    /// `403 {"error":"device revoked"}`: the relay recognised the signature as this account's
    /// device and refused it because that device was revoked -- from another device, or by an
    /// administrator. Reachable only by the holder of the device's secret key (the relay verifies
    /// the signature first), so it is a statement about *this* machine's credential.
    Revoked {
        account_id: String,
        display_name: String,
        relay_url: String,
    },
    /// `403 {"error":"account suspended"}` (#747).
    Suspended {
        account_id: String,
        display_name: String,
        relay_url: String,
    },
    /// Anything else, worded as before.
    Other(RelayRestError),
}

impl std::fmt::Display for AccountAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Revoked {
                account_id,
                display_name,
                relay_url,
            } => write!(
                f,
                "error: account {account_id} ({display_name}) was revoked on this device by {relay_url}\n  this machine's key for it no longer signs in; its keys are kept so its archives stay readable\n  sign in again:  kax login {relay_url}"
            ),
            Self::Suspended {
                account_id,
                display_name,
                relay_url,
            } => write!(
                f,
                "error: account {account_id} ({display_name}) is suspended on {relay_url}\n  ask the relay's operator; signing in again will not lift it"
            ),
            Self::Other(err) => write!(f, "{err}"),
        }
    }
}

impl AccountAuthError {
    /// Whether this is one of the two refusals that name the account, as opposed to a transport
    /// or relay failure a verb words in its own way.
    pub(crate) fn names_the_account(&self) -> bool {
        !matches!(self, Self::Other(_))
    }
}

/// Mint a user token for `account` at `relay_url`, telling a revoked or suspended account apart
/// from every other failure.
pub(crate) async fn authenticate_account(
    account: &Account,
    relay_url: &str,
    http: Arc<dyn HttpTransport>,
) -> Result<String, AccountAuthError> {
    let result = RelayRest::new(
        relay_url.to_string(),
        account.user_id.clone(),
        account.public_key.clone(),
        account.secret_key.clone(),
        http,
    )
    .authenticate()
    .await;
    result.map_err(|err| match err {
        RelayRestError::DeviceRevoked => AccountAuthError::Revoked {
            account_id: account.account_id.clone(),
            display_name: account.display_name.clone(),
            relay_url: relay_url.to_string(),
        },
        RelayRestError::AccountSuspended => AccountAuthError::Suspended {
            account_id: account.account_id.clone(),
            display_name: account.display_name.clone(),
            relay_url: relay_url.to_string(),
        },
        other => AccountAuthError::Other(other),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_archive::{HttpRequest, HttpResponse};

    /// A relay that answers the challenge and then refuses the verify with `verify`.
    struct Relay {
        verify: (u16, serde_json::Value),
    }

    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(&self, request: HttpRequest) -> kax_archive::Result<HttpResponse> {
            let (status, body) = if request.url.ends_with("/auth/challenge") {
                (
                    200,
                    serde_json::json!({ "challengeId": "c1", "nonce": "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }),
                )
            } else {
                self.verify.clone()
            };
            Ok(HttpResponse {
                status,
                body: body.to_string().into_bytes(),
            })
        }
    }

    fn account() -> Account {
        let keys = kax_crypto::generate_signing_key_pair();
        Account {
            account_id: "acc123".into(),
            relay_url: "https://relay.test".into(),
            user_id: "u1".into(),
            public_key: keys.public_key,
            secret_key: keys.secret_key,
            display_name: "Dee".into(),
            ..Default::default()
        }
    }

    async fn refusal(status: u16, body: serde_json::Value) -> AccountAuthError {
        authenticate_account(
            &account(),
            "https://relay.test",
            Arc::new(Relay {
                verify: (status, body),
            }),
        )
        .await
        .expect_err("refused")
    }

    #[tokio::test]
    async fn a_revoked_device_names_the_account_and_the_relay() {
        let err = refusal(403, serde_json::json!({ "error": "device revoked" })).await;
        assert!(matches!(err, AccountAuthError::Revoked { .. }), "{err:?}");
        let text = err.to_string();
        assert!(text.contains("acc123"), "{text}");
        assert!(text.contains("Dee"), "{text}");
        assert!(text.contains("was revoked on this device"), "{text}");
        assert!(text.contains("https://relay.test"), "{text}");
        assert!(text.contains("kax login https://relay.test"), "{text}");
    }

    #[tokio::test]
    async fn a_suspended_account_is_not_reported_as_revoked() {
        let err = refusal(403, serde_json::json!({ "error": "account suspended" })).await;
        assert!(matches!(err, AccountAuthError::Suspended { .. }), "{err:?}");
        assert!(err.to_string().contains("is suspended on"), "{err}");
    }

    #[tokio::test]
    async fn any_other_refusal_keeps_its_old_wording() {
        let err = refusal(401, serde_json::json!({ "error": "unauthorized" })).await;
        assert!(!err.names_the_account());
        assert_eq!(err.to_string(), "relay POST /auth/verify failed: 401");
        // A 403 whose body is not one of the two is not guessed at either.
        let err = refusal(403, serde_json::json!({ "error": "something new" })).await;
        assert!(!err.names_the_account(), "{err:?}");
    }
}
