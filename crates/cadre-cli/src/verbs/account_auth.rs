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
//! # Known limit: a revocation between two sign-ins
//!
//! The wording above covers the sign-in each verb makes **first**. `attach`, `spawn --machine` and
//! `ps` then dial machines through `RelayTransportClient`, which signs in again on its own without
//! this module's witness. A device revoked in the gap between the two is reported by the dial in
//! its old words (a connect refusal naming the status), and `ps` -- which has always treated a
//! machine that does not answer as an empty row -- still exits 0. Closing that needs the forwarder's
//! error type to carry the refusal body, which is #980's file in flight; recorded rather than
//! widened here. (Raised by an independent review.)
//!
//! # Resolved once
//!
//! [`resolve_for_verb`] is called once per invocation and its [`cadred::paths::Account`] is then
//! threaded through the verb. Nothing below re-reads `active-account.json`, so the desktop app
//! switching accounts while `cadre ps` is running does not move `ps` to the other account halfway.

use std::sync::{Arc, Mutex};

use cadre_archive::{HttpRequest, HttpResponse, HttpTransport};
use cadre_forwarder::rest::{RelayRest, RelayRestError};
use cadred::paths::{Account, AccountRefusal};

use super::NOT_LOGGED_IN;

/// Resolve the account a verb acts as, printing the refusal when there is none.
///
/// `Err` carries the exit code, so a verb's first lines are
/// `let user = match resolve_for_verb(..) { Ok(u) => u, Err(code) => return code };`.
pub(crate) fn resolve_for_verb(
    account: Option<&str>,
    relay_url_override: Option<&str>,
) -> Result<Account, u8> {
    let config_dir = cadred::paths::default_config_dir();
    match cadred::paths::resolve_named_account(&config_dir, account, relay_url_override) {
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
                "error: account {account_id} ({display_name}) was revoked on this device by {relay_url}\n  this machine's key for it no longer signs in; its keys are kept so its archives stay readable\n  sign in again:  cadre login {relay_url}"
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
///
/// [`RelayRestError::Status`] carries the status and not the body, and on `POST /auth/verify` a
/// `403` is two different facts (revoked device, suspended account) with two different remedies.
/// So the transport is wrapped for the one exchange and the refusal body read from what passed
/// through it, rather than widening `cadre-forwarder`'s error type for a distinction only a human
/// reading a terminal needs.
pub(crate) async fn authenticate_account(
    account: &Account,
    relay_url: &str,
    http: Arc<dyn HttpTransport>,
) -> Result<String, AccountAuthError> {
    let witness = Arc::new(VerifyWitness {
        inner: http,
        refusal: Mutex::new(None),
    });
    let result = RelayRest::new(
        relay_url.to_string(),
        account.user_id.clone(),
        account.public_key.clone(),
        account.secret_key.clone(),
        Arc::clone(&witness) as Arc<dyn HttpTransport>,
    )
    .authenticate()
    .await;
    match result {
        Ok(token) => Ok(token),
        Err(RelayRestError::Status { status: 403, route }) if route.ends_with("/auth/verify") => {
            let refusal = witness
                .refusal
                .lock()
                .expect("verify witness poisoned")
                .clone();
            let named = |make: fn(String, String, String) -> AccountAuthError| {
                make(
                    account.account_id.clone(),
                    account.display_name.clone(),
                    relay_url.to_string(),
                )
            };
            match refusal.as_deref() {
                Some("device revoked") => Err(named(|account_id, display_name, relay_url| {
                    AccountAuthError::Revoked {
                        account_id,
                        display_name,
                        relay_url,
                    }
                })),
                Some("account suspended") => Err(named(|account_id, display_name, relay_url| {
                    AccountAuthError::Suspended {
                        account_id,
                        display_name,
                        relay_url,
                    }
                })),
                _ => Err(AccountAuthError::Other(RelayRestError::Status {
                    status: 403,
                    route,
                })),
            }
        }
        Err(err) => Err(AccountAuthError::Other(err)),
    }
}

/// An [`HttpTransport`] that remembers the `error` of a refused `/auth/verify`, and changes
/// nothing else about the exchange.
struct VerifyWitness {
    inner: Arc<dyn HttpTransport>,
    refusal: Mutex<Option<String>>,
}

#[async_trait::async_trait]
impl HttpTransport for VerifyWitness {
    async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
        let is_verify = request.url.ends_with("/auth/verify");
        let response = self.inner.send(request).await?;
        if is_verify && response.status == 403 {
            let error = serde_json::from_slice::<serde_json::Value>(&response.body)
                .ok()
                .and_then(|body| body.get("error")?.as_str().map(str::to_owned));
            *self.refusal.lock().expect("verify witness poisoned") = error;
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A relay that answers the challenge and then refuses the verify with `verify`.
    struct Relay {
        verify: (u16, serde_json::Value),
    }

    #[async_trait::async_trait]
    impl HttpTransport for Relay {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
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
        let keys = cadre_crypto::generate_signing_key_pair();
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
        assert!(text.contains("cadre login https://relay.test"), "{text}");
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
