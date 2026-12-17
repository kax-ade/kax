//! Profile pictures are selected and decoded locally. No file paths cross the UI bridge.
use crate::{feedback, resolve_state_dir};
use kax_archive::{HttpRequest, HttpTransport};
use kax_forwarder::rest::RelayRest;
use kaxd::http::DaemonHttpTransport;
use std::sync::Arc;

pub async fn picture(
    id: String,
    origin: String,
    user: String,
    action: String,
) -> Result<Option<String>, String> {
    let dir = resolve_state_dir(None);
    let lookup = || {
        kaxd::paths::resolve_named_account(&dir, Some(&id), None)
            .ok()
            .filter(|a| {
                a.account_id == id && a.user_id == user && a.relay_url == origin && !a.signed_out
            })
            .ok_or("The saved membership changed.")
    };
    let account = lookup()?;
    let body = match action.as_str() {
        "read" | "remove" => None,
        "select" => {
            let Some(file) = rfd::AsyncFileDialog::new()
                .add_filter("Picture", &["png", "jpg", "jpeg", "webp"])
                .pick_file()
                .await
            else {
                return Ok(None);
            };
            Some(
                tokio::task::spawn_blocking(move || {
                    feedback::avatar(&feedback::read_picture(file.path())?)
                })
                .await
                .map_err(|_| "Could not prepare the picture.")??,
            )
        }
        _ => return Err("Invalid picture action.".into()),
    };
    if lookup()?.public_key != account.public_key {
        return Err("The saved membership changed.".into());
    }
    let http = Arc::new(DaemonHttpTransport::new());
    let token = RelayRest::new(
        &origin,
        &user,
        account.public_key.clone(),
        account.secret_key,
        http.clone(),
    )
    .authenticate()
    .await
    .map_err(|_| "Could not verify this device.")?;
    if lookup()?.public_key != account.public_key {
        return Err("The saved membership changed.".into());
    }
    let base = origin.trim_end_matches('/');
    if action != "read" {
        let mut write_headers = vec![("authorization".into(), format!("Bearer {token}"))];
        if body.is_some() {
            write_headers.push(("content-type".into(), "image/png".into()));
        }
        let res = http
            .send(HttpRequest {
                method: if body.is_some() { "PUT" } else { "DELETE" },
                url: format!("{base}/auth/avatar"),
                headers: write_headers,
                body,
            })
            .await
            .map_err(|_| "Could not update the profile picture.")?;
        if !res.ok() {
            return Err(format!(
                "Could not update the profile picture ({}).",
                res.status
            ));
        }
    }
    let result = read(http.as_ref(), base, &token, &user, None).await;
    if action != "read" && result.is_err() {
        // The write succeeded. Discard a stale preview even if reloading it failed.
        return Ok(Some(String::new()));
    }
    result.map(Some)
}

pub async fn read(
    http: &dyn HttpTransport,
    base: &str,
    token: &str,
    user: &str,
    version: Option<&str>,
) -> Result<String, String> {
    if matches!(user, "" | "." | "..") {
        return Err("Invalid user.".into());
    }
    let mut url = url::Url::parse(base).map_err(|_| "Invalid server address.")?;
    url.path_segments_mut()
        .map_err(|_| "Invalid server address.")?
        .pop_if_empty()
        .extend(["users", user, "avatar"]);
    let mut headers = vec![("authorization".into(), format!("Bearer {token}"))];
    if let Some(version) = version {
        url.query_pairs_mut().append_pair("v", version);
    } else {
        headers.push(("cache-control".into(), "no-cache".into()));
    }
    let res = http
        .send(HttpRequest {
            method: "GET",
            url: url.into(),
            headers,
            body: None,
        })
        .await
        .map_err(|_| "Could not load the profile picture.")?;
    if res.status == 404 {
        return Ok(String::new());
    }
    if !res.ok() {
        return Err(format!(
            "Could not load the profile picture ({}).",
            res.status
        ));
    }
    let bytes = tokio::task::spawn_blocking(move || feedback::avatar(&res.body))
        .await
        .map_err(|_| "Could not load picture.")??;
    Ok(format!(
        "data:image/png;base64,{}",
        crate::base64_encode(&bytes)
    ))
}
