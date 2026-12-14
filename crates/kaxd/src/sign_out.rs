//! Shared by the CLI and native desktop. Credentials stay on the machine.

use kax_archive::{HttpRequest, HttpTransport};

/// What sign-out did remotely, so the printed report cannot claim more than happened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Revocation {
    /// `POST /auth/logout` returned 2xx.
    Revoked,
    /// No refresh token was stored, so there was nothing to revoke — the state a `kax login`
    /// account is always in, because the device flow never issues one (C14).
    NothingToRevoke,
    /// The call was attempted and failed. Sign-out still happened locally (C15).
    Failed(String),
}

/// Revoke the refresh token, if there is one.
///
/// `POST /auth/logout` is unauthenticated and takes `{refreshToken}`; it answers `{ok:true}`
/// whether or not the token was live, because "logging out a token that was already revoked is not
/// an error a client should handle" (`services/api/internal/server/accounts_writes.go:797-804`). It
/// does 400 an invalid *body*, which is why an absent token skips the call rather than sending an
/// empty string.
pub async fn revoke_refresh_token(
    http: &dyn HttpTransport,
    relay_url: &str,
    refresh_token: Option<&str>,
) -> Revocation {
    let Some(token) = refresh_token.filter(|token| !token.is_empty()) else {
        return Revocation::NothingToRevoke;
    };
    let base = relay_url.strip_suffix('/').unwrap_or(relay_url);
    let body = match serde_json::to_vec(&serde_json::json!({ "refreshToken": token })) {
        Ok(body) => body,
        Err(err) => return Revocation::Failed(err.to_string()),
    };
    let response = http
        .send(HttpRequest {
            method: "POST",
            url: format!("{base}/auth/logout"),
            headers: vec![("content-type".to_string(), "application/json".to_string())],
            body: Some(body),
        })
        .await;
    match response {
        Ok(response) if response.ok() => Revocation::Revoked,
        Ok(response) => Revocation::Failed(format!("status {}", response.status)),
        Err(err) => Revocation::Failed(err.to_string()),
    }
}

/// Sign out locally before any network call. Only the issuing relay can receive
/// the old refresh token; never take a destination from an override or UI field.
///
/// # Errors
/// Returns the storage error if the local account could not be signed out.
pub async fn sign_out(
    dir: &std::path::Path,
    account: &crate::paths::Account,
    http: &dyn HttpTransport,
) -> std::io::Result<Revocation> {
    crate::paths::sign_out_account(dir, &account.relay_url, &account.user_id)?;
    // Bound only the network phase. An unreachable relay must not hold the
    // server switcher indefinitely once the local write has succeeded.
    Ok(tokio::time::timeout(
        std::time::Duration::from_secs(5),
        revoke_refresh_token(http, &account.relay_url, account.refresh_token.as_deref()),
    )
    .await
    .unwrap_or_else(|_| Revocation::Failed("timeout".to_owned())))
}
