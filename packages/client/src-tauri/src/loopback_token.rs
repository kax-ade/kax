//! `cadre_loopback_token` (#746): hand the webview the local daemon's capability token.
//!
//! The daemon requires the token in `client.hello` by default, and the token lives in
//! `<stateDir>/daemon.lock`, which the webview has no way to read — it has no filesystem access at
//! all (`capabilities/default.json`). The Godot bridge already reads the same file from this side
//! (`godot_play_bridge.rs`); this is that read, offered to the page.
//!
//! **What it will not do is hand the token to an arbitrary URL.** `daemonUrl` is a user setting
//! (Settings → Connection) and can name any host. The token is only returned when the URL the page
//! is about to dial is `ws://127.0.0.1:<the port daemon.lock records>` — the one address the daemon
//! binds, so the daemon that minted it. Anything else gets `None`, and the page dials without one, which a
//! token-requiring daemon refuses; that is the right failure for a URL that is not this machine's
//! daemon.
//!
//! It hands over the lock's boot **nonce** with the token (#995 §1). The page sends the token only to
//! a listener that proves it holds it; a daemon that predates that proof cannot give one, and is
//! recognised instead by the nonce its pre-auth `daemon.info` reports, which only the lock records.
//!
//! What it does not change: a script already running in the main window could call this, just as it
//! can call `cadre_exec`. The token is a capability against *other* local users and against web
//! pages (which the daemon's `Origin` allowlist refuses before any hello), not against code already
//! inside this app.

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Lock {
    port: u16,
    token: String,
    #[serde(default)]
    nonce: String,
}

/// What the page is handed: the token, and the boot nonce for an older daemon's identity check.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackCredentials {
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boot_nonce: Option<String>,
}

/// The credentials in `lock_json` when `url` names the daemon it describes; `None` otherwise.
pub fn credentials_for(lock_json: &str, url: &str) -> Option<LoopbackCredentials> {
    let lock: Lock = serde_json::from_str(lock_json).ok()?;
    if lock.port == 0 || lock.token.is_empty() {
        return None;
    }
    (loopback_port(url)? == lock.port).then(|| LoopbackCredentials {
        token: lock.token,
        boot_nonce: (!lock.nonce.is_empty()).then_some(lock.nonce),
    })
}

/// The token alone; see [`credentials_for`].
#[cfg(test)]
fn token_for(lock_json: &str, url: &str) -> Option<String> {
    credentials_for(lock_json, url).map(|credentials| credentials.token)
}

/// The port of a `ws://127.0.0.1:<port>` URL with no user-info. Everything else is `None`: `wss://`,
/// another host, a lookalike host — and **`localhost` and `[::1]`**, on purpose. The daemon binds
/// IPv4 only, so `[::1]:<port>` is a different socket that another local user may hold, and
/// `localhost` may resolve to it first; handing the token to either could give it to them. A
/// daemon URL spelled that way dials without the token and is refused, which is the loud failure.
fn loopback_port(url: &str) -> Option<u16> {
    let rest = url
        .get(..5)
        .filter(|scheme| scheme.eq_ignore_ascii_case("ws://"))
        .map(|_| &url[5..])?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return None;
    }
    let (host, port) = authority.split_once(':')?;
    if host != "127.0.0.1" {
        return None;
    }
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    port.parse().ok()
}

/// The command. `Ok(None)` when there is no lock (the daemon is not running) or the URL is not the
/// locked daemon's; the page treats both as "dial without a token".
#[tauri::command(async)]
pub fn cadre_loopback_token(url: String) -> Result<Option<LoopbackCredentials>, String> {
    let path = crate::paths::state_dir()?.join("daemon.lock");
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Ok(None);
    };
    Ok(credentials_for(&raw, &url))
}

#[cfg(test)]
mod tests {
    use super::{credentials_for, token_for, LoopbackCredentials};

    #[test]
    fn the_boot_nonce_rides_with_the_token_in_camel_case() {
        let credentials = credentials_for(LOCK, "ws://127.0.0.1:7878").unwrap();
        assert_eq!(
            credentials,
            LoopbackCredentials {
                token: "tok".into(),
                boot_nonce: Some("n".into())
            }
        );
        assert_eq!(
            serde_json::to_string(&credentials).unwrap(),
            r#"{"token":"tok","bootNonce":"n"}"#
        );
        let no_nonce = LOCK.replace(r#""nonce":"n","#, "");
        assert_eq!(
            serde_json::to_string(&credentials_for(&no_nonce, "ws://127.0.0.1:7878").unwrap())
                .unwrap(),
            r#"{"token":"tok"}"#
        );
    }

    const LOCK: &str = r#"{"schema":1,"pid":7,"port":7878,"nonce":"n","startedAt":"t","startedBy":"app","token":"tok"}"#;

    #[test]
    fn the_locked_daemons_own_url_gets_the_token() {
        for url in [
            "ws://127.0.0.1:7878",
            "WS://127.0.0.1:7878/",
            "ws://127.0.0.1:7878/?x=1",
        ] {
            assert_eq!(token_for(LOCK, url).as_deref(), Some("tok"), "{url}");
        }
    }

    #[test]
    fn any_other_url_gets_nothing() {
        for url in [
            "ws://127.0.0.1:7879",
            "ws://10.0.0.2:7878",
            // Not the address the daemon binds: see `loopback_port`.
            "ws://localhost:7878",
            "ws://[::1]:7878",
            "wss://127.0.0.1:7878",
            "ws://127.0.0.1",
            "ws://localhost.attacker.example:7878",
            "ws://127.0.0.1.attacker.example:7878",
            "ws://user@127.0.0.1:7878",
            "ws://attacker.example/127.0.0.1:7878",
            "http://127.0.0.1:7878",
            "",
        ] {
            assert_eq!(token_for(LOCK, url), None, "{url} was given the token");
        }
    }

    #[test]
    fn a_lock_without_a_bound_port_or_a_token_gives_nothing() {
        let unbound = LOCK.replace("\"port\":7878", "\"port\":0");
        assert_eq!(token_for(&unbound, "ws://127.0.0.1:0"), None);
        let empty = LOCK.replace("\"token\":\"tok\"", "\"token\":\"\"");
        assert_eq!(token_for(&empty, "ws://127.0.0.1:7878"), None);
        assert_eq!(token_for("not json", "ws://127.0.0.1:7878"), None);
    }
}
