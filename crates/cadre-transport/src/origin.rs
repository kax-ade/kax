//! Which `Origin` may open the loopback socket (#746).
//!
//! The daemon binds `127.0.0.1`, which keeps it off the network but not away from a **web page**:
//! any page the user visits can ask the browser to open a WebSocket to a loopback port, and the
//! browser will send that page's `Origin` with the upgrade. So the upgrade is where a page is told
//! no, before it can send a single frame.
//!
//! What is allowed, and why each entry is there:
//!
//! - **No `Origin` header at all.** Browsers always send one on a WebSocket upgrade; native clients
//!   (the `cadre` CLI, the Tauri shell's Rust bridge, a daemon probing its predecessor) never do.
//!   Refusing its absence would lock out every native client and exclude no page.
//! - **The Tauri webview's origin on this platform** ([`tauri_origins`]): `tauri://localhost` on
//!   macOS and Linux, `http://tauri.localhost` / `https://tauri.localhost` on Windows (which of the
//!   two depends on `useHttpsScheme`). Only this platform's are admitted, and that matters for the
//!   Windows pair: Chromium resolves `*.localhost` to loopback, so on macOS or Linux a page served
//!   by *any* local web server on port 80 or 443 would present exactly `http://tauri.localhost`.
//!   On Windows the webview claims that host itself.
//! - **Loopback `http` origins, in development builds only** — `vite` serving the app on
//!   `http://localhost:3000`, and the Playwright suites on their own ports. A release build refuses
//!   them: in production they could be any other program's local web server.
//! - Anything named in `CADRE_ALLOWED_ORIGINS` (see [`OriginPolicy::from_env`]), an explicit,
//!   logged operator decision.
//!
//! Deliberately **not** allowed: the relay-served browser build. A page has no way to read
//! `daemon.lock`, and the token is not something to hand one, so that build reaches machines only
//! through the relay. If it is ever to drive a local daemon directly, it needs a pairing flow of its
//! own rather than an entry here.
//!
//! This is one of two halves. The other is the capability token in `client.hello`
//! ([`crate::TransportServerOptions::require_token`]), which is what excludes another local user —
//! a native client sends no `Origin`, so this check cannot tell one user's CLI from another's.

/// Every origin a Tauri webview presents on some platform. [`tauri_origins`] is the subset this
/// platform's webview uses, and the only one the policy admits.
pub const TAURI_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// The Tauri webview's origins **on this platform**, compared case-insensitively.
#[must_use]
pub fn tauri_origins() -> &'static [&'static str] {
    if cfg!(windows) {
        &TAURI_ORIGINS[1..]
    } else {
        &TAURI_ORIGINS[..1]
    }
}

/// The environment variable naming extra origins to allow, comma-separated.
pub const ALLOWED_ORIGINS_ENV: &str = "CADRE_ALLOWED_ORIGINS";

/// The upgrade-time `Origin` rule. See the module docs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OriginPolicy {
    /// Allow `http://localhost:<port>`, `http://127.0.0.1:<port>` and `http://[::1]:<port>`.
    /// Defaults to whether this is a debug build.
    pub allow_loopback_http: bool,
    /// Exact origins allowed in addition to [`tauri_origins`], lower-cased.
    pub extra: Vec<String>,
}

impl Default for OriginPolicy {
    /// This platform's Tauri origins, plus loopback `http` in a debug build. No extras.
    fn default() -> Self {
        Self {
            allow_loopback_http: cfg!(debug_assertions),
            extra: Vec::new(),
        }
    }
}

impl OriginPolicy {
    /// [`Self::default`] plus whatever [`ALLOWED_ORIGINS_ENV`] names.
    ///
    /// Blank entries are dropped, and `*` is **not** a wildcard: an operator who writes it gets an
    /// origin nothing will ever present, rather than a socket open to every page on the web.
    #[must_use]
    pub fn from_env() -> Self {
        let mut policy = Self::default();
        if let Ok(raw) = std::env::var(ALLOWED_ORIGINS_ENV) {
            policy.extra = parse_origin_list(&raw);
        }
        policy
    }

    /// Whether a connection whose upgrade carried `origin` (`None` when absent) may proceed.
    #[must_use]
    pub fn allows(&self, origin: Option<&str>) -> bool {
        let Some(origin) = origin else { return true };
        let origin = origin.trim().to_ascii_lowercase();
        if tauri_origins().contains(&origin.as_str())
            || self.extra.iter().any(|allowed| *allowed == origin)
        {
            return true;
        }
        self.allow_loopback_http && is_loopback_http_origin(&origin)
    }
}

/// Split a comma-separated origin list, lower-casing and dropping blanks.
#[must_use]
pub fn parse_origin_list(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|entry| entry.trim().trim_end_matches('/').to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

/// `http://localhost[:port]`, `http://127.0.0.1[:port]` or `http://[::1][:port]`, and nothing
/// that merely starts with one of those (`http://localhost.evil.example` is a different host).
fn is_loopback_http_origin(origin: &str) -> bool {
    let Some(authority) = origin.strip_prefix("http://") else {
        return false;
    };
    let host = if let Some(rest) = authority.strip_prefix("[::1]") {
        if rest.is_empty() {
            return true;
        }
        let Some(port) = rest.strip_prefix(':') else {
            return false;
        };
        return is_port(port);
    } else {
        authority
    };
    match host.split_once(':') {
        Some((name, port)) => is_loopback_name(name) && is_port(port),
        None => is_loopback_name(host),
    }
}

fn is_loopback_name(name: &str) -> bool {
    name == "localhost" || name == "127.0.0.1"
}

fn is_port(port: &str) -> bool {
    !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release() -> OriginPolicy {
        OriginPolicy {
            allow_loopback_http: false,
            extra: Vec::new(),
        }
    }

    fn dev() -> OriginPolicy {
        OriginPolicy {
            allow_loopback_http: true,
            extra: Vec::new(),
        }
    }

    #[test]
    fn a_native_client_sends_no_origin_and_is_allowed() {
        assert!(release().allows(None));
    }

    #[test]
    fn this_platforms_tauri_origin_is_allowed_in_any_build_and_in_any_case() {
        for origin in tauri_origins() {
            assert!(release().allows(Some(origin)), "{origin}");
            assert!(
                release().allows(Some(&origin.to_ascii_uppercase())),
                "{origin} upper-cased"
            );
        }
    }

    /// Off Windows, `http(s)://tauri.localhost` is just a host that resolves to loopback, so any
    /// local web server on 80/443 could present it; on Windows the webview owns it.
    #[test]
    fn another_platforms_tauri_origin_is_refused() {
        for origin in TAURI_ORIGINS
            .iter()
            .filter(|origin| !tauri_origins().contains(origin))
        {
            assert!(
                !release().allows(Some(origin)),
                "{origin} is not this platform's webview"
            );
            assert!(
                !dev().allows(Some(origin)),
                "{origin} is not this platform's webview"
            );
        }
    }

    #[test]
    fn a_foreign_origin_is_refused_in_every_build() {
        for origin in [
            "https://attacker.example",
            "null",
            "",
            "tauri://localhost.attacker.example",
            "http://tauri.localhost.attacker.example",
            "file://",
            // The relay-served browser build is deliberately absent (#746).
            "https://cadre.gear.dev",
        ] {
            assert!(
                !release().allows(Some(origin)),
                "release allowed {origin:?}"
            );
            assert!(!dev().allows(Some(origin)), "dev allowed {origin:?}");
        }
    }

    #[test]
    fn loopback_http_is_a_development_allowance_only() {
        for origin in [
            "http://localhost:3000",
            "http://127.0.0.1:3100",
            "http://[::1]:5173",
            "http://localhost",
        ] {
            assert!(dev().allows(Some(origin)), "dev refused {origin}");
            assert!(!release().allows(Some(origin)), "release allowed {origin}");
        }
    }

    #[test]
    fn a_loopback_lookalike_is_not_loopback() {
        for origin in [
            "http://localhost.attacker.example",
            "http://localhost:3000.attacker.example",
            "http://127.0.0.1.attacker.example:80",
            "http://localhost:",
            "http://[::1]x",
            "https://localhost:3000",
            "ws://localhost:3000",
        ] {
            assert!(!dev().allows(Some(origin)), "dev allowed {origin}");
        }
    }

    #[test]
    fn the_env_list_adds_exact_origins_and_has_no_wildcard() {
        let policy = OriginPolicy {
            allow_loopback_http: false,
            extra: parse_origin_list(" https://Staging.Example/ , ,* "),
        };
        assert!(policy.allows(Some("https://staging.example")));
        assert!(
            !policy.allows(Some("https://attacker.example")),
            "`*` must not be a wildcard"
        );
    }

    #[test]
    fn the_default_tracks_the_build_profile() {
        assert_eq!(
            OriginPolicy::default().allow_loopback_http,
            cfg!(debug_assertions)
        );
    }
}
