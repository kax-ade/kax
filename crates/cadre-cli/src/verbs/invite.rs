//! `invite.ts` — minting, listing and revoking the machine enrollment credential (#16).
//!
//! Before this, adding a machine meant four hand-run `curl`s from `deploy/README.md`. The first two
//! are what `cadre login <relay-url>` already does, so the whole sequence collapses to two
//! authenticated REST calls made with the identity in `user.json`.
//!
//! # The defaults are the security posture
//!
//! An auth key is a bearer secret handed over out of band, so what this mints is **single-use** and
//! lives for **one hour** unless the admin says otherwise, and the relay caps any lifetime at
//! [`AUTH_KEY_MAX_TTL_SECONDS`]. The old documented invocation was `maxUses: 0` (unlimited) with a
//! 30-day life; that is the exact shape of secret #16 exists to stop handing out.
//!
//! # Nothing here is validated, and that is the port rather than a shortcut
//!
//! `invite.ts`'s `relayJson` ends in `return (await res.json()) as T` — a TypeScript cast, which
//! checks nothing at runtime. Unlike `fanout.ts`, which zod-parses every row, this file trusts the
//! relay completely. Three consequences are load-bearing and are reproduced:
//!
//! 1. **A role this build has never heard of does not break the command.** `selectWorkspace`
//!    compares `w.role` against a two-member set and treats anything else as "not manageable";
//!    `cadre workspaces` prints it verbatim. Decoding into [`cadre_protocol::generated::WorkspaceRole`]
//!    — a closed four-member enum — would fail the *whole* listing instead, which is precisely the
//!    defect #112 already shipped once for `pathStyle`.
//! 2. **An absent `revokedAt` reads as revoked.** `describeAuthKeyState` tests `!== null`, and
//!    `undefined !== null`. See [`describe_auth_key_state`].
//! 3. **`--json` prints what the relay sent**, not a re-encoding of what this build understands, so
//!    a field added by a newer relay survives the round trip. Each row therefore keeps its
//!    [`serde_json::Value`] beside the fields the human-readable output needs.
//!
//! The one thing that is *not* preserved is **key order** inside those `--json` objects:
//! `serde_json::Map` is a `BTreeMap` here, so keys come out alphabetically where
//! `JSON.stringify` emits them in the order the relay wrote them. Enabling `preserve_order` would
//! change `serde_json` for every crate in the workspace through feature unification, which is a
//! large blast radius for a cosmetic difference in one command's machine-readable output.

use std::sync::Arc;

use cadre_archive::{HttpRequest, HttpTransport};
use cadre_daemon_support::timestamps::parse_rfc3339;

use super::relay_rest::encode_uri_component;

/// `AUTH_KEY_MAX_TTL_SECONDS` — `packages/protocol/src/relay.ts:578`, `30 * 24 * 60 * 60`.
///
/// Declared here rather than in `cadre-protocol` because that crate's Rust surface is generated
/// from the JSON Schema artifact, and a constant is not a schema: the artifact carries the *bound*
/// as `ttlSeconds`'s `maximum`, not as a named export. Written as the same product of four factors
/// the TypeScript uses, so the two read as the same statement.
pub const AUTH_KEY_MAX_TTL_SECONDS: i64 = 30 * 24 * 60 * 60;

/// One hour. Long enough to paste into chat and be used, short enough that a stale paste is inert.
pub const DEFAULT_INVITE_TTL_SECONDS: i64 = 3600;

/// Roles that may mint an auth key — the same ladder `canManage` enforces on the relay.
const MANAGING_ROLES: [&str; 2] = ["owner", "admin"];

/// `--ttl` as seconds.
///
/// Accepts a bare number of seconds or a `30m` / `2h` / `7d` suffix, because an expiry an admin has
/// to compute in seconds is an expiry they will set too long.
///
/// # Errors
///
/// The three refusal sentences `invite.test.ts` pins: not a duration, not greater than zero, and
/// beyond the relay's cap — the last naming the bound, so a fixable error does not arrive as a 400.
pub fn parse_ttl_seconds(raw: &str) -> Result<i64, String> {
    let malformed = || {
        // `${raw}`, not the trimmed value: the message quotes what was typed.
        format!("--ttl must be a duration like 30m, 2h, 7d, or a number of seconds (got {raw})")
    };
    // `/^(\d+)([smhd]?)$/` against `raw.trim()`. No sign, no decimal point, no exponent — which is
    // what makes `-5m`, `1e3` and `2w` all land on the same sentence.
    let trimmed = raw.trim();
    let (digits, unit) = match trimmed.strip_suffix(['s', 'm', 'h', 'd']) {
        Some(digits) => (digits, &trimmed[digits.len()..]),
        None => (trimmed, ""),
    };
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err(malformed());
    }
    let multiplier = match unit {
        "" | "s" => 1.0_f64,
        "m" => 60.0,
        "h" => 3600.0,
        "d" => 86_400.0,
        _ => return Err(malformed()),
    };
    // `Number(match[1])` is an f64 and so is the product, which is what makes an absurd digit
    // string land on the cap rather than wrapping: `Number("9".repeat(30)) * 86400` is a finite
    // huge float, and `f64::INFINITY` beyond that is still `> AUTH_KEY_MAX_TTL_SECONDS`.
    let seconds = digits.parse::<f64>().map_err(|_| malformed())? * multiplier;
    if seconds <= 0.0 {
        return Err("--ttl must be greater than zero".to_string());
    }
    if seconds > AUTH_KEY_MAX_TTL_SECONDS as f64 {
        // Refused here as well as at the relay so the answer names the bound instead of being a 400.
        return Err(format!(
            "--ttl must not exceed {AUTH_KEY_MAX_TTL_SECONDS}s (30d); an enrollment key is a bearer secret"
        ));
    }
    Ok(seconds as i64)
}

/// An authenticated relay, as every call below needs it.
///
/// The `fetchImpl` the TypeScript takes as an option becomes a required transport, for the reason
/// [`super::relay_rest`]'s header gives: Rust has no ambient `fetch`, and one HTTP stack per
/// process is the workspace's standing rule.
pub struct RelaySession {
    pub relay_url: String,
    pub token: String,
    pub http: Arc<dyn HttpTransport>,
}

/// `describeStatus` — a per-call reading of one status code, in place of the generic message.
type DescribeStatus<'a> = Option<&'a dyn Fn(u16) -> Option<String>>;

/// One authenticated JSON call — `invite.ts:46-69`.
///
/// # Errors
///
/// `describeStatus(status)` when it answers, otherwise
/// `relay <METHOD> <path> failed (<status>): <detail>`. A request that never completed keeps the
/// transport's own words, as `fetch` rejecting does.
async fn relay_json(
    session: &RelaySession,
    method: &'static str,
    path: &str,
    body: Option<serde_json::Value>,
    describe_status: DescribeStatus<'_>,
) -> Result<serde_json::Value, String> {
    // `${session.relayUrl.replace(/\/$/, "")}${path}` — one trailing slash, not every one.
    let base = session
        .relay_url
        .strip_suffix('/')
        .unwrap_or(&session.relay_url);
    let mut headers = vec![(
        "authorization".to_string(),
        format!("Bearer {}", session.token),
    )];
    if body.is_some() {
        headers.push(("content-type".to_string(), "application/json".to_string()));
    }
    let response = session
        .http
        .send(HttpRequest {
            method,
            url: format!("{base}{path}"),
            headers,
            body: match &body {
                Some(value) => Some(serde_json::to_vec(value).map_err(|err| err.to_string())?),
                None => None,
            },
        })
        .await
        .map_err(|err| err.to_string())?;
    if !(200..300).contains(&response.status) {
        if let Some(described) = describe_status.and_then(|describe| describe(response.status)) {
            return Err(described);
        }
        // `res.json().catch(() => ({}))`, so an HTML error page still produces a sentence.
        let payload: serde_json::Value = serde_json::from_slice(&response.body)
            .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()));
        let detail = payload
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown error");
        return Err(format!(
            "relay {method} {path} failed ({}): {detail}",
            response.status
        ));
    }
    serde_json::from_slice(&response.body).map_err(|err| err.to_string())
}

/// One `/workspaces` row, read the way `invite.ts` reads it: three fields off an unvalidated body.
#[derive(Clone, Debug, PartialEq)]
pub struct Workspace {
    pub workspace_id: String,
    pub name: String,
    /// A free string, not a closed enum. See the module docs.
    pub role: String,
    /// `"trusted"` or `"private"` (defaults to `"trusted"` when absent on older relays, #981).
    pub trust_mode: String,
    /// The row exactly as it arrived — what `--json` prints.
    pub raw: serde_json::Value,
}

impl Workspace {
    fn from_value(raw: serde_json::Value) -> Self {
        let field = |key: &str| {
            raw.get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let trust_mode = raw
            .get("trustMode")
            .and_then(serde_json::Value::as_str)
            .filter(|v| !v.is_empty())
            .unwrap_or("trusted")
            .to_string();
        Self {
            workspace_id: field("workspaceId"),
            name: field("name"),
            role: field("role"),
            trust_mode,
            raw,
        }
    }

    fn manageable(&self) -> bool {
        MANAGING_ROLES.contains(&self.role.as_str())
    }
}

/// One `auth-keys` row, likewise.
#[derive(Clone, Debug, PartialEq)]
pub struct AuthKey {
    pub id: String,
    pub role: String,
    pub name: String,
    pub max_uses: i64,
    pub uses: i64,
    pub created_at: String,
    pub created_by_user_id: String,
    pub expires_at: String,
    /// `undefined` and `null` are different values here, and the difference decides what
    /// [`describe_auth_key_state`] answers. `None` is *absent*.
    pub revoked_at: Option<serde_json::Value>,
    pub raw: serde_json::Value,
}

impl AuthKey {
    fn from_value(raw: serde_json::Value) -> Self {
        let text = |key: &str| {
            raw.get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let number = |key: &str| {
            raw.get(key)
                .and_then(serde_json::Value::as_i64)
                .unwrap_or_default()
        };
        Self {
            id: text("id"),
            role: text("role"),
            name: text("name"),
            max_uses: number("maxUses"),
            uses: number("uses"),
            created_at: text("createdAt"),
            created_by_user_id: text("createdByUserId"),
            expires_at: text("expiresAt"),
            revoked_at: raw.get("revokedAt").cloned(),
            raw,
        }
    }
}

fn rows(body: &serde_json::Value) -> Vec<serde_json::Value> {
    // `as WorkspaceInfo[]` on something that is not an array leaves an object whose `.map` throws.
    // An empty list is the closest honest answer here and is what an empty relay sends anyway.
    body.as_array().cloned().unwrap_or_default()
}

/// `GET /workspaces`.
///
/// # Errors
///
/// [`relay_json`]'s.
pub async fn list_workspaces(session: &RelaySession) -> Result<Vec<Workspace>, String> {
    let body = relay_json(session, "GET", "/workspaces", None, None).await?;
    Ok(rows(&body).into_iter().map(Workspace::from_value).collect())
}

/// `POST /workspaces`.
///
/// # Errors
///
/// [`relay_json`]'s.
pub async fn create_workspace(session: &RelaySession, name: &str) -> Result<Workspace, String> {
    create_workspace_with_trust_mode(session, name, None).await
}

/// `POST /workspaces` with an optional `trustMode` (`"trusted"` or `"private"`, #981).
///
/// # Errors
///
/// [`relay_json`]'s.
pub async fn create_workspace_with_trust_mode(
    session: &RelaySession,
    name: &str,
    trust_mode: Option<&str>,
) -> Result<Workspace, String> {
    let mut payload = serde_json::json!({ "name": name });
    if let Some(mode) = trust_mode {
        payload["trustMode"] = serde_json::Value::String(mode.to_string());
    }
    let body = relay_json(session, "POST", "/workspaces", Some(payload), None).await?;
    Ok(Workspace::from_value(body))
}

/// Which workspace a credential is for — `invite.ts:89-116`.
///
/// With no `--workspace` the answer has to be unambiguous or refused: silently picking the first of
/// several would scope a credential to a workspace the admin did not name, and the scope is the
/// only thing limiting what the credential can enrol into.
///
/// # Errors
///
/// One of five sentences, each of which names what to do next; three of them list the workspaces
/// the caller could have meant.
pub fn select_workspace(
    workspaces: &[Workspace],
    requested: Option<&str>,
) -> Result<Workspace, String> {
    let describe = |rows: &[&Workspace]| {
        rows.iter()
            .map(|w| format!("  {}  {}  ({})", w.workspace_id, w.name, w.role))
            .collect::<Vec<_>>()
            .join("\n")
    };
    if let Some(requested) = requested {
        if let Some(by_id) = workspaces.iter().find(|w| w.workspace_id == requested) {
            return Ok(by_id.clone());
        }
        let by_name: Vec<&Workspace> = workspaces.iter().filter(|w| w.name == requested).collect();
        if by_name.len() == 1 {
            return Ok(by_name[0].clone());
        }
        if by_name.len() > 1 {
            return Err(format!(
                "{} workspaces are named \"{requested}\"; pass --workspace <id>:\n{}",
                by_name.len(),
                describe(&by_name)
            ));
        }
        return Err(if workspaces.is_empty() {
            format!(
                "no workspace matches \"{requested}\" — you are not a member of any workspace on this relay"
            )
        } else {
            format!(
                "no workspace matches \"{requested}\". Yours:\n{}",
                describe(&workspaces.iter().collect::<Vec<_>>())
            )
        });
    }

    let manageable: Vec<&Workspace> = workspaces.iter().filter(|w| w.manageable()).collect();
    if manageable.len() == 1 {
        return Ok(manageable[0].clone());
    }
    if manageable.is_empty() {
        return Err(if workspaces.is_empty() {
            "no workspace on this relay yet — create one with `cadre workspaces create <name>`"
                .to_string()
        } else {
            format!(
                "you are a member of {} workspace(s) but own or administer none, so you cannot mint an enrollment key. Ask an owner.",
                workspaces.len()
            )
        });
    }
    Err(format!(
        "you manage {} workspaces; pass --workspace <id|name>:\n{}",
        manageable.len(),
        describe(&manageable)
    ))
}

pub struct MintOptions<'a> {
    pub workspace: Option<&'a str>,
    pub role: &'a str,
    pub uses: i64,
    pub ttl_seconds: i64,
    pub name: &'a str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MintedAuthKey {
    pub auth_key: String,
    pub info: AuthKey,
    pub workspace: Workspace,
}

/// `POST /workspaces/:id/auth-keys`.
///
/// # Errors
///
/// [`select_workspace`]'s, [`relay_json`]'s, or — for the relay's uniform 401 — the role the caller
/// is missing. The route answers 401 for "not a manager" as well as for "no token", deliberately;
/// this call always carries a token, so the first reading is the actionable one.
pub async fn mint_auth_key(
    session: &RelaySession,
    options: &MintOptions<'_>,
) -> Result<MintedAuthKey, String> {
    let workspace = select_workspace(&list_workspaces(session).await?, options.workspace)?;
    mint_auth_key_for(session, &workspace, options).await
}

/// [`mint_auth_key`] with the workspace already resolved.
///
/// Split out for a caller that has just resolved one itself and would otherwise pay for a second
/// `GET /workspaces` — and, worse, read a *different* answer from it, since the two lists are
/// fetched at different moments. `cadre machine add` resolves the workspace before it decides
/// whether to mint at all, so the resolution has to be reusable rather than repeated.
///
/// # Errors
///
/// [`relay_json`]'s, or the role sentence for the relay's uniform 401.
pub async fn mint_auth_key_for(
    session: &RelaySession,
    workspace: &Workspace,
    options: &MintOptions<'_>,
) -> Result<MintedAuthKey, String> {
    let workspace = workspace.clone();
    let denied = |status: u16| {
        (status == 401).then(|| {
            format!(
                "not allowed to mint an enrollment key for workspace {} ({}): \
                 minting needs the owner or admin role there, and you have {}. \
                 Ask an owner of that workspace.",
                workspace.name, workspace.workspace_id, workspace.role
            )
        })
    };
    let minted = relay_json(
        session,
        "POST",
        &format!(
            "/workspaces/{}/auth-keys",
            encode_uri_component(&workspace.workspace_id)
        ),
        Some(serde_json::json!({
            "name": options.name,
            "role": options.role,
            "maxUses": options.uses,
            "ttlSeconds": options.ttl_seconds,
        })),
        Some(&denied),
    )
    .await?;
    Ok(MintedAuthKey {
        auth_key: minted
            .get("authKey")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
        info: AuthKey::from_value(
            minted
                .get("info")
                .cloned()
                .unwrap_or(serde_json::Value::Null),
        ),
        workspace,
    })
}

/// `GET /workspaces/:id/auth-keys`.
///
/// # Errors
///
/// [`relay_json`]'s.
pub async fn list_auth_keys(
    session: &RelaySession,
    workspace_id: &str,
) -> Result<Vec<AuthKey>, String> {
    let body = relay_json(
        session,
        "GET",
        &format!(
            "/workspaces/{}/auth-keys",
            encode_uri_component(workspace_id)
        ),
        None,
        None,
    )
    .await?;
    Ok(rows(&body).into_iter().map(AuthKey::from_value).collect())
}

/// `DELETE /workspaces/:id/auth-keys/:keyId`.
///
/// # Errors
///
/// [`relay_json`]'s, with the same 401 reading [`mint_auth_key`] applies — a caller that sent a
/// token and got 401 has either named a key that is not there or does not manage the workspace.
pub async fn revoke_auth_key(
    session: &RelaySession,
    workspace_id: &str,
    key_id: &str,
) -> Result<(), String> {
    let denied = |status: u16| {
        (status == 401).then(|| {
            format!(
                "cannot revoke {key_id}: no such key in workspace {workspace_id}, or you do not manage that workspace"
            )
        })
    };
    relay_json(
        session,
        "DELETE",
        &format!(
            "/workspaces/{}/auth-keys/{}",
            encode_uri_component(workspace_id),
            encode_uri_component(key_id)
        ),
        None,
        Some(&denied),
    )
    .await?;
    Ok(())
}

/// How an auth key reads once it has been spent, expired or revoked — for `cadre invite list`.
///
/// **Two inherited readings, both reproduced.** `info.revokedAt !== null` is true for an *absent*
/// `revokedAt` as well as for a timestamp, so a row missing the field reads as revoked. And
/// `Date.parse(...)` of an unparseable timestamp is `NaN`, and `NaN <= now` is false, so a key with
/// a broken `expiresAt` reads as live rather than expired.
#[must_use]
pub fn describe_auth_key_state(info: &AuthKey, now_ms: i64) -> &'static str {
    if !matches!(info.revoked_at, Some(serde_json::Value::Null)) {
        return "revoked";
    }
    if let Some((seconds, nanos)) = parse_rfc3339(&info.expires_at) {
        if seconds * 1_000 + i64::from(nanos / 1_000_000) <= now_ms {
            return "expired";
        }
    }
    if info.max_uses != 0 && info.uses >= info.max_uses {
        return "spent";
    }
    "live"
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use cadre_archive::HttpResponse;
    use std::sync::Mutex;

    /// One recorded request: method, path, decoded body, `authorization` header.
    type Call = (String, String, Option<serde_json::Value>, Option<String>);

    /// `invite.test.ts`'s `stubRelay`: a relay that answers from a table and records what it was
    /// asked, keyed by `"<METHOD> <path>"` exactly as the original is.
    struct StubRelay {
        routes: Vec<(&'static str, u16, serde_json::Value)>,
        calls: Mutex<Vec<Call>>,
    }

    impl StubRelay {
        fn new(routes: Vec<(&'static str, u16, serde_json::Value)>) -> Arc<Self> {
            Arc::new(Self {
                routes,
                calls: Mutex::new(Vec::new()),
            })
        }

        fn calls(&self) -> Vec<Call> {
            self.calls.lock().expect("calls").clone()
        }
    }

    #[async_trait]
    impl HttpTransport for StubRelay {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
            let path = request.url.replace("http://relay.test", "");
            let key = format!("{} {path}", request.method);
            self.calls.lock().expect("calls").push((
                request.method.to_string(),
                path,
                request
                    .body
                    .as_deref()
                    .and_then(|raw| serde_json::from_slice(raw).ok()),
                request
                    .headers
                    .iter()
                    .find(|(name, _)| name == "authorization")
                    .map(|(_, value)| value.clone()),
            ));
            let (_, status, body) = self
                .routes
                .iter()
                .find(|(route, _, _)| *route == key)
                .unwrap_or_else(|| panic!("unexpected request: {key}"));
            Ok(HttpResponse {
                status: *status,
                body: serde_json::to_vec(body).expect("body"),
            })
        }
    }

    fn session(http: Arc<StubRelay>) -> RelaySession {
        RelaySession {
            relay_url: "http://relay.test".into(),
            token: "tok".into(),
            http,
        }
    }

    fn workspace_value(id: &str, name: &str, role: &str) -> serde_json::Value {
        serde_json::json!({
            "workspaceId": id, "name": name, "role": role,
            "createdAt": "1970-01-01T00:00:00.000Z",
        })
    }

    fn workspace(id: &str, name: &str, role: &str) -> Workspace {
        Workspace::from_value(workspace_value(id, name, role))
    }

    fn auth_key_value(overrides: serde_json::Value) -> serde_json::Value {
        let mut base = serde_json::json!({
            "id": "k-1", "workspaceId": "w-1", "role": "member", "name": "invite",
            "maxUses": 1, "uses": 0, "createdByUserId": "u-1",
            "expiresAt": "2026-08-16T01:00:00.000Z", "revokedAt": serde_json::Value::Null,
            "createdAt": "2026-08-16T00:00:00.000Z",
        });
        let (Some(object), Some(extra)) = (base.as_object_mut(), overrides.as_object()) else {
            return base;
        };
        for (key, value) in extra {
            object.insert(key.clone(), value.clone());
        }
        base
    }

    /// `Date.parse("2026-08-16T00:00:00.000Z")` — the `now` the state tests are written against.
    const NOW_MS: i64 = 1_786_838_400_000;

    /// `invite.test.ts`: "reads durations and bare seconds".
    #[test]
    fn parse_ttl_seconds_reads_durations_and_bare_seconds() {
        assert_eq!(parse_ttl_seconds("900"), Ok(900));
        assert_eq!(parse_ttl_seconds("30m"), Ok(1800));
        assert_eq!(parse_ttl_seconds("2h"), Ok(7200));
        assert_eq!(parse_ttl_seconds("7d"), Ok(604_800));
        // `raw.trim()` is applied before the match, so surrounding space is not a refusal.
        assert_eq!(parse_ttl_seconds("  30m  "), Ok(1800));
    }

    /// `invite.test.ts`: "refuses a lifetime beyond the relay's cap, naming the bound".
    #[test]
    fn a_lifetime_beyond_the_relays_cap_is_refused_by_naming_the_bound() {
        assert_eq!(
            parse_ttl_seconds("31d"),
            Err(
                "--ttl must not exceed 2592000s (30d); an enrollment key is a bearer secret".into()
            )
        );
        assert!(parse_ttl_seconds("365d")
            .expect_err("365d")
            .contains("bearer secret"));
        // Exactly the cap is allowed; one second past it is not.
        assert_eq!(parse_ttl_seconds("30d"), Ok(AUTH_KEY_MAX_TTL_SECONDS));
        assert_eq!(
            parse_ttl_seconds("2592001"),
            Err(
                "--ttl must not exceed 2592000s (30d); an enrollment key is a bearer secret".into()
            )
        );
        // A digit string too large for an integer lands on the cap rather than wrapping.
        assert!(parse_ttl_seconds(&"9".repeat(40))
            .expect_err("huge")
            .contains("must not exceed"));
    }

    /// `invite.test.ts`: "refuses zero, negatives and things that are not durations".
    #[test]
    fn zero_negatives_and_non_durations_are_refused() {
        assert_eq!(
            parse_ttl_seconds("0"),
            Err("--ttl must be greater than zero".into())
        );
        assert_eq!(
            parse_ttl_seconds("0m"),
            Err("--ttl must be greater than zero".into())
        );
        for bad in [
            "-5m", "soon", "2w", "", "1.5h", "1e3", "30 m", "0x10", "m", "30md",
        ] {
            assert_eq!(
                parse_ttl_seconds(bad),
                Err(format!(
                    "--ttl must be a duration like 30m, 2h, 7d, or a number of seconds (got {bad})"
                )),
                "{bad}"
            );
        }
    }

    /// `invite.test.ts`: "uses the one workspace the caller manages".
    #[test]
    fn the_one_manageable_workspace_is_chosen_without_asking() {
        let rows = vec![
            workspace("w-1", "Dev", "owner"),
            workspace("w-2", "Other", "viewer"),
        ];
        assert_eq!(
            select_workspace(&rows, None).expect("one").workspace_id,
            "w-1"
        );
    }

    /// `invite.test.ts`: "refuses to guess between several manageable workspaces". The workspace
    /// *is* the credential's scope, so picking one silently would scope a key to a workspace the
    /// admin never named.
    #[test]
    fn several_manageable_workspaces_are_refused_rather_than_guessed_between() {
        let rows = vec![
            workspace("w-1", "Dev", "owner"),
            workspace("w-2", "Ops", "admin"),
        ];
        assert_eq!(
            select_workspace(&rows, None).expect_err("ambiguous"),
            "you manage 2 workspaces; pass --workspace <id|name>:\n  w-1  Dev  (owner)\n  w-2  Ops  (admin)"
        );
    }

    /// `invite.test.ts`: "names the command that fixes an empty relay".
    #[test]
    fn an_empty_relay_is_answered_with_the_command_that_fixes_it() {
        assert_eq!(
            select_workspace(&[], None).expect_err("empty"),
            "no workspace on this relay yet — create one with `cadre workspaces create <name>`"
        );
    }

    /// `invite.test.ts`: "refuses when the caller is only a member, rather than sending them into
    /// a 401".
    #[test]
    fn a_caller_who_manages_nothing_is_refused_here_rather_than_at_the_relay() {
        assert_eq!(
            select_workspace(&[workspace("w-1", "Dev", "member")], None).expect_err("member"),
            "you are a member of 1 workspace(s) but own or administer none, so you cannot mint an enrollment key. Ask an owner."
        );
    }

    /// `invite.test.ts`: "matches --workspace by id and by name, and lists the options when it
    /// matches neither".
    #[test]
    fn workspace_matches_by_id_then_by_name_and_lists_the_options_otherwise() {
        let rows = vec![
            workspace("w-1", "Dev", "owner"),
            workspace("w-2", "Ops", "admin"),
        ];
        assert_eq!(
            select_workspace(&rows, Some("w-2")).expect("by id").name,
            "Ops"
        );
        assert_eq!(
            select_workspace(&rows, Some("Ops"))
                .expect("by name")
                .workspace_id,
            "w-2"
        );
        assert_eq!(
            select_workspace(&rows, Some("Nope")).expect_err("neither"),
            "no workspace matches \"Nope\". Yours:\n  w-1  Dev  (owner)\n  w-2  Ops  (admin)"
        );
        assert_eq!(
            select_workspace(&[], Some("Nope")).expect_err("no memberships"),
            "no workspace matches \"Nope\" — you are not a member of any workspace on this relay"
        );
    }

    /// `invite.test.ts`: "refuses an ambiguous --workspace name instead of taking the first".
    #[test]
    fn an_ambiguous_workspace_name_is_refused_instead_of_taking_the_first() {
        let rows = vec![
            workspace("w-1", "Dev", "owner"),
            workspace("w-2", "Dev", "admin"),
        ];
        assert_eq!(
            select_workspace(&rows, Some("Dev")).expect_err("ambiguous"),
            "2 workspaces are named \"Dev\"; pass --workspace <id>:\n  w-1  Dev  (owner)\n  w-2  Dev  (admin)"
        );
    }

    /// A `--workspace` naming a workspace the caller cannot manage is **selected anyway** — the
    /// role check only guards the *implicit* choice. The relay's 401 is what refuses it, and
    /// `mintAuthKey` turns that into the sentence naming the missing role.
    #[test]
    fn an_explicit_workspace_is_selected_even_when_the_caller_only_views_it() {
        let rows = vec![workspace("w-1", "Dev", "viewer")];
        assert_eq!(
            select_workspace(&rows, Some("w-1")).expect("explicit").role,
            "viewer"
        );
    }

    /// **The looseness this module exists for**: a role no build has heard of neither selects nor
    /// crashes. A closed enum here would take the whole listing down.
    #[test]
    fn a_role_this_build_has_never_heard_of_is_carried_rather_than_refused() {
        let rows = vec![
            workspace("w-1", "Dev", "guest"),
            workspace("w-2", "Ops", "owner"),
        ];
        assert_eq!(
            select_workspace(&rows, None)
                .expect("one manageable")
                .workspace_id,
            "w-2"
        );
        assert_eq!(
            select_workspace(&rows, Some("w-1")).expect("explicit").role,
            "guest"
        );
    }

    /// `invite.test.ts`: "mints against the resolved workspace and carries the limits it was
    /// given".
    #[tokio::test]
    async fn mints_against_the_resolved_workspace_and_carries_the_limits_it_was_given() {
        let info = auth_key_value(serde_json::json!({}));
        let http = StubRelay::new(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_value("w-1", "Dev", "owner")]),
            ),
            (
                "POST /workspaces/w-1/auth-keys",
                200,
                serde_json::json!({ "authKey": "raw-secret", "info": info }),
            ),
        ]);
        let minted = mint_auth_key(
            &session(http.clone()),
            &MintOptions {
                workspace: None,
                role: "member",
                uses: 1,
                ttl_seconds: DEFAULT_INVITE_TTL_SECONDS,
                name: "bob-laptop",
            },
        )
        .await
        .expect("mint");

        assert_eq!(minted.auth_key, "raw-secret");
        assert_eq!(minted.info.raw, info);
        assert_eq!(minted.workspace, workspace("w-1", "Dev", "owner"));

        let calls = http.calls();
        assert_eq!(calls[1].0, "POST");
        assert_eq!(calls[1].1, "/workspaces/w-1/auth-keys");
        assert_eq!(calls[1].3, Some("Bearer tok".to_string()));
        assert_eq!(
            calls[1].2,
            Some(serde_json::json!({
                "name": "bob-laptop", "role": "member", "maxUses": 1, "ttlSeconds": 3600,
            }))
        );
    }

    /// `invite.test.ts`: "turns the relay's uniform 401 into the role the caller is missing".
    #[tokio::test]
    async fn a_uniform_401_becomes_the_role_the_caller_is_missing() {
        let http = StubRelay::new(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_value("w-1", "Dev", "admin")]),
            ),
            (
                "POST /workspaces/w-1/auth-keys",
                401,
                serde_json::json!({ "error": "unauthorized" }),
            ),
        ]);
        let err = mint_auth_key(
            &session(http),
            &MintOptions {
                workspace: None,
                role: "member",
                uses: 1,
                ttl_seconds: 3600,
                name: "x",
            },
        )
        .await
        .expect_err("401");
        assert_eq!(
            err,
            "not allowed to mint an enrollment key for workspace Dev (w-1): minting needs the owner or admin role there, and you have admin. Ask an owner of that workspace."
        );
    }

    /// Any status but 401 keeps the generic sentence, which names the route.
    #[tokio::test]
    async fn a_status_the_describer_does_not_claim_keeps_the_generic_sentence() {
        let http = StubRelay::new(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_value("w-1", "Dev", "owner")]),
            ),
            (
                "POST /workspaces/w-1/auth-keys",
                500,
                serde_json::json!({ "error": "boom" }),
            ),
        ]);
        let err = mint_auth_key(
            &session(http),
            &MintOptions {
                workspace: None,
                role: "member",
                uses: 1,
                ttl_seconds: 3600,
                name: "x",
            },
        )
        .await
        .expect_err("500");
        assert_eq!(
            err,
            "relay POST /workspaces/w-1/auth-keys failed (500): boom"
        );
    }

    /// `invite.test.ts`: "lists keys and never receives a raw token to print".
    #[tokio::test]
    async fn listing_keys_never_receives_a_raw_token_to_print() {
        let info = auth_key_value(serde_json::json!({}));
        let http = StubRelay::new(vec![(
            "GET /workspaces/w-1/auth-keys",
            200,
            serde_json::json!([info]),
        )]);
        let keys = list_auth_keys(&session(http), "w-1").await.expect("list");
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].id, "k-1");
        assert!(
            !serde_json::to_string(&keys[0].raw)
                .expect("json")
                .contains("authKey"),
            "the relay stores a hash; there is no key to leak here"
        );
    }

    /// `invite.test.ts`: "revokes a key, and says what a 401 means for a caller that has a token".
    #[tokio::test]
    async fn revoking_a_key_names_the_route_and_reads_a_401_as_a_caller_with_a_token() {
        let http = StubRelay::new(vec![(
            "DELETE /workspaces/w-1/auth-keys/k-1",
            200,
            serde_json::json!({ "ok": true }),
        )]);
        revoke_auth_key(&session(http.clone()), "w-1", "k-1")
            .await
            .expect("revoke");
        assert_eq!(http.calls()[0].0, "DELETE");
        assert_eq!(http.calls()[0].1, "/workspaces/w-1/auth-keys/k-1");
        assert_eq!(
            http.calls()[0].2,
            None,
            "no body, so no content-type either"
        );

        let denied = StubRelay::new(vec![(
            "DELETE /workspaces/w-1/auth-keys/k-9",
            401,
            serde_json::json!({ "error": "unauthorized" }),
        )]);
        assert_eq!(
            revoke_auth_key(&session(denied), "w-1", "k-9")
                .await
                .expect_err("401"),
            "cannot revoke k-9: no such key in workspace w-1, or you do not manage that workspace"
        );
    }

    /// Ids reach a path through `encodeURIComponent`, because a value containing `/`, `?` or `#`
    /// would silently address a different route than the one intended.
    #[tokio::test]
    async fn ids_are_escaped_before_they_reach_a_path() {
        let http = StubRelay::new(vec![(
            "DELETE /workspaces/w%2F1/auth-keys/k%3Fx",
            200,
            serde_json::json!({ "ok": true }),
        )]);
        revoke_auth_key(&session(http.clone()), "w/1", "k?x")
            .await
            .expect("revoke");
        assert_eq!(http.calls()[0].1, "/workspaces/w%2F1/auth-keys/k%3Fx");
    }

    /// `invite.test.ts`: "distinguishes live, spent, expired and revoked".
    #[test]
    fn the_four_states_are_distinguished() {
        let key = |overrides: serde_json::Value| AuthKey::from_value(auth_key_value(overrides));
        assert_eq!(
            describe_auth_key_state(&key(serde_json::json!({})), NOW_MS),
            "live"
        );
        assert_eq!(
            describe_auth_key_state(&key(serde_json::json!({ "uses": 1 })), NOW_MS),
            "spent"
        );
        assert_eq!(
            describe_auth_key_state(&key(serde_json::json!({ "maxUses": 0, "uses": 9 })), NOW_MS),
            "live",
            "maxUses 0 is the relay's spelling of unlimited"
        );
        assert_eq!(
            describe_auth_key_state(
                &key(serde_json::json!({ "expiresAt": "2026-08-15T23:59:59.999Z" })),
                NOW_MS
            ),
            "expired"
        );
        assert_eq!(
            describe_auth_key_state(
                &key(serde_json::json!({ "revokedAt": "2026-08-16T00:00:00.000Z" })),
                NOW_MS
            ),
            "revoked"
        );
        // Revocation wins over everything else, as the order of the checks says.
        assert_eq!(
            describe_auth_key_state(
                &key(serde_json::json!({ "revokedAt": "2026-08-16T00:00:00.000Z", "uses": 1 })),
                NOW_MS
            ),
            "revoked"
        );
    }

    #[test]
    fn expiry_uses_the_parsed_instant_at_millisecond_precision() {
        let describe = |expires_at: &str, now_ms| {
            let key = AuthKey::from_value(auth_key_value(serde_json::json!({
                "expiresAt": expires_at,
                "uses": 1,
            })));
            describe_auth_key_state(&key, now_ms)
        };
        assert_eq!(
            describe("1970-01-01t01:00:00.000999999+01:00", 0),
            "expired"
        );
        assert_eq!(describe("1969-12-31 23:59:59.999999999z", -2), "spent");
        assert_eq!(describe("1969-12-31 23:59:59.999999999z", -1), "expired");
        assert_eq!(describe("1969-12-31T23:59:60.123Z", 122), "spent");
        assert_eq!(describe("1969-12-31T23:59:60.123Z", 123), "expired");
    }

    /// The two inherited readings, pinned so a later tidy-up has to be deliberate.
    #[test]
    fn an_absent_revoked_at_reads_as_revoked_and_a_broken_expiry_reads_as_live() {
        let mut without_revoked = auth_key_value(serde_json::json!({}));
        without_revoked
            .as_object_mut()
            .expect("object")
            .remove("revokedAt");
        assert_eq!(
            describe_auth_key_state(&AuthKey::from_value(without_revoked), NOW_MS),
            "revoked",
            "`undefined !== null` is true, so the absent field reads as revoked"
        );

        let broken =
            AuthKey::from_value(auth_key_value(serde_json::json!({ "expiresAt": "soon" })));
        assert_eq!(
            describe_auth_key_state(&broken, NOW_MS),
            "live",
            "`Date.parse(\"soon\")` is NaN and `NaN <= now` is false"
        );
    }
}
