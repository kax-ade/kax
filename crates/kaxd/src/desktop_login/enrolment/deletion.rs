//! A destructive request belongs to the reviewed membership, not the active fleet.
use super::{
    approvals::membership, device_token, Account, HttpRequest, HttpResponse, HttpTransport,
};
use crate::paths;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use zeroize::Zeroizing;

/// # Errors
/// Reject stale identities, transport failures and unrecognized refusals. Once the
/// server confirms deletion, report local cleanup separately, never as a retry.
pub async fn delete_account(
    dir: &Path,
    http: Arc<dyn HttpTransport>,
    id: &str,
    url: &str,
    user: &str,
    password: String,
) -> Result<String, String> {
    let password = Zeroizing::new(password);
    if password.is_empty() {
        return Ok(json!({"kind":"password-required"}).to_string());
    }
    let account = membership(dir, id, url, user)?;
    super::super::check_origin(url.trim_end_matches('/'))?;
    let token = Zeroizing::new(device_token(&account, http.clone()).await?);
    if membership(dir, id, url, user)? != account {
        return Err("The saved membership changed.".into());
    }
    let response = send(http.as_ref(), url, &token, &password).await?;
    if response.ok() {
        return Ok(
            json!({"kind":"deleted","cleanupFailed":retire(dir, &account).is_err()}).to_string(),
        );
    }
    refusal(&response).map(|out| out.to_string())
}

async fn send(
    http: &dyn HttpTransport,
    url: &str,
    token: &str,
    password: &str,
) -> Result<HttpResponse, String> {
    #[derive(serde::Serialize)]
    struct Proof<'a> {
        password: &'a str,
    }
    http.send(HttpRequest {
        method: "DELETE",
        url: format!("{}/auth/account", url.trim_end_matches('/')),
        headers: vec![
            ("authorization".into(), format!("Bearer {token}")),
            ("content-type".into(), "application/json".into()),
        ],
        body: Some(
            serde_json::to_vec(&Proof { password })
                .map_err(|_| "Could not prepare the request.")?,
        ),
    })
    .await
    .map_err(|_| "Could not confirm deletion. Check your account on the server.".into())
}

fn refusal(response: &HttpResponse) -> Result<Value, String> {
    if response.status == 401 {
        return Ok(json!({"kind":"signed-out"}));
    }
    if matches!(response.status, 403 | 409) {
        let body: Value = serde_json::from_slice(&response.body).unwrap_or_default();
        let kind = match body["error"].as_str() {
            Some("password required") => "password-required",
            Some("password incorrect") => "password-incorrect",
            Some("administrator accounts are deleted by an operator") => "administrator",
            Some("workspace in use") => {
                let workspaces:Vec<_>=body["workspaces"].as_array().into_iter().flatten().filter_map(|w|
                    Some(json!({"id":w["id"].as_str()?,"name":w["name"].as_str()?,"reason":w["reason"].as_str()}))
                ).collect();
                return Ok(json!({"kind":"workspace-in-use","workspaces":workspaces}));
            }
            _ => return Err("The server refused account deletion.".into()),
        };
        return Ok(json!({"kind":kind}));
    }
    Err(format!(
        "Could not confirm deletion (HTTP {}).",
        response.status
    ))
}

fn retire(dir: &Path, account: &Account) -> Result<(), String> {
    let retained = Account {
        signed_out: true,
        deleted_at_relay: true,
        refresh_token: None,
        ..account.clone()
    };
    paths::save_checked_account(dir, &retained, || {
        if membership(
            dir,
            &account.account_id,
            &account.relay_url,
            &account.user_id,
        )? != *account
        {
            return Err("The saved membership changed.".into());
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn password_is_sent_only_to_the_named_account_and_not_echoed_on_refusal() {
        struct Mock;
        #[async_trait::async_trait]
        impl HttpTransport for Mock {
            async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
                assert_eq!(req.method, "DELETE");
                assert_eq!(req.url, "https://test.invalid/auth/account");
                assert_eq!(req.headers[0].1, "Bearer own");
                assert_eq!(
                    serde_json::from_slice::<Value>(&req.body.unwrap()).unwrap(),
                    json!({"password":" demo "})
                );
                Ok(HttpResponse{status:409,body:serde_json::to_vec(&json!({"error":"workspace in use","workspaces":[{"id":"a","name":"Team","reason":"in use","extra":"demo"}]})).unwrap()})
            }
        }
        let mut r = send(&Mock, "https://test.invalid/", "own", " demo ")
            .await
            .unwrap();
        assert_eq!(
            refusal(&r).unwrap(),
            json!({"kind":"workspace-in-use","workspaces":[{"id":"a","name":"Team","reason":"in use"}]})
        );
        r.status = 307;
        assert!(refusal(&r).is_err());
        r.status = 401;
        assert_eq!(refusal(&r).unwrap()["kind"], "signed-out");
    }

    #[test]
    fn retained_keys_cannot_sign_in_and_a_replacement_device_is_never_removed() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let id = paths::account_id_for("https://test.invalid", "owner");
        let mut account = Account {
            account_id: id.clone(),
            relay_url: "https://test.invalid".into(),
            user_id: "owner".into(),
            public_key: "device".into(),
            secret_key: "retain".into(),
            refresh_token: Some("discard".into()),
            ..Account::default()
        };
        paths::append_account(dir, &account).unwrap();
        paths::write_active_account_id(dir, &id).unwrap();
        let stale = account.clone();
        account.public_key = "replacement".into();
        paths::append_account(dir, &account).unwrap();
        assert!(retire(dir, &stale).is_err());
        assert_eq!(paths::read_active_account_id(dir), Some(id));
        retire(dir, &account).unwrap();
        let retained = paths::read_accounts(dir).pop().unwrap();
        assert!(retained.signed_out && retained.deleted_at_relay);
        assert_eq!(retained.secret_key, "retain");
        assert!(retained.refresh_token.is_none() && paths::read_active_account_id(dir).is_none());
    }
}
