//! The relay's two read-only REST calls — a port of `packages/cli/src/fanout.ts`.
//!
//! `GET /machines` is `cadre ps`'s roster; `GET /machines/:id/sessions` is how `cadre attach`
//! finds which machine owns a session id. Forty-nine lines of TypeScript, and every one of the
//! interesting decisions is in the two `z.array(...).parse(...)` calls.
//!
//! # Injected transport rather than an ambient one
//!
//! `fanout.ts` takes `fetchImpl: typeof fetch = fetch` and its tests pass a fake. Rust has no
//! ambient `fetch`, so the parameter becomes a requirement — and rather than inventing a second
//! injection point, this reuses [`cadre_archive::HttpTransport`], which the daemon's own HTTP
//! client already implements ([`cadred::http::DaemonHttpTransport`]). One HTTP stack per process:
//! two would mean two proxy configurations, two TLS trust stores and two sets of timeouts, and the
//! one that silently disagrees is whichever nobody is watching.
//!
//! # Schema parity, per the measured inventory
//!
//! `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md` §1 is the specification for
//! everything below. Four behaviours are preserved on purpose and each has a test asserting the
//! odd value **survives**:
//!
//! 1. **`pathStyle` is `.catch(undefined)`** — the one forward-compatible enum field in the whole
//!    protocol, and the one that already shipped as a bug. The generated type degrades it itself
//!    since #134; a hand-written shim used to do it here.
//! 2. **A legacy `class` key is migrated to `state` before validation**, including the surprising
//!    branch where an *unrecognised* class is treated as `app-managed` rather than as absent. See
//!    [`decode_registry_sessions`].
//! 3. **Unknown keys are stripped, never rejected** — no `.strict()` appears anywhere in
//!    `packages/cli` or `packages/protocol`, and the additive-compatibility policy is built on it.
//! 4. **One bad row aborts the whole call.** `fetchMachines` uses `.parse`, not `.safeParse`, so a
//!    single unparseable machine takes the command down rather than being skipped. Reproduced.
//!
//! And three where this port is knowingly *not* identical, listed so they are decisions rather
//! than discoveries:
//!
//! - **The error text for a decode failure.** `ZodError.message` is a multi-line JSON dump of the
//!   issue array and `cli.ts:1210` prints it raw after `error: `. This produces serde's one-line
//!   message instead. Strictly better for a reader, but it is a change, and a test that pinned the
//!   dump would have been pinning zod's formatter rather than CADRE's behaviour.
//! - **`z.string().min(1)` is not enforced.** `MachineId`, `SessionId` and `Timestamp` are all
//!   `String` in `cadre-protocol`, which accepts `""` where zod refuses it — the crate leaves
//!   `minLength` to a validator by design. So this port is *looser* than the TypeScript for a relay
//!   that sends an empty `machineId`. Not corrected here: doing it in one call site would leave the
//!   other forty schemas in the crate disagreeing with it.
//! - **`SessionOccupant`'s `.refine()`** — `(kind === "process") === (pid !== undefined)` — is not
//!   enforced by the generated type either, so `{kind:"process"}` with no pid decodes here and is
//!   refused there. It is not reachable from this module (`RegistrySession` has no occupant), but
//!   `cadre ps`'s `[occupied by pid N]` badge reads it, so it is recorded rather than left for PR 3
//!   to rediscover.

use cadre_archive::{HttpRequest, HttpTransport};
use cadre_protocol::generated::{MachineInfo, RegistrySession};
use serde_json::Value;

/// `${relayUrl.replace(/\/$/, "")}${path}`.
///
/// `.replace(/\/$/, "")` strips **one** trailing slash, not every one — `trim_end_matches('/')`
/// would turn `http://relay.test//` into `http://relay.test` where the TypeScript leaves
/// `http://relay.test/`. A relay behind a path-rewriting proxy is exactly where that difference
/// stops being theoretical.
fn relay_path(relay_url: &str, path: &str) -> String {
    let base = relay_url.strip_suffix('/').unwrap_or(relay_url);
    format!("{base}{path}")
}

/// `encodeURIComponent`, which is what `fanout.ts:40` wraps the machine id in.
///
/// The unreserved set is JavaScript's, not RFC 3986's: `encodeURIComponent` additionally leaves
/// `!`, `'`, `(`, `)` and `*` alone. A percent-encoder that escaped those would still produce a
/// URL the relay resolves the same way, but it would produce a *different string*, and the
/// relay's route matching is on the raw segment.
pub(crate) fn encode_uri_component(value: &str) -> String {
    const UNRESERVED: &[u8] = b"-_.!~*'()";
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || UNRESERVED.contains(byte) {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// One authenticated `GET`, returning the parsed body.
///
/// `route_label` is the phrasing the TypeScript's `throw` uses, so the message a user sees is the
/// same string. Everything that is not a 2xx is that message; a transport failure keeps the
/// transport's own words, as `fetch` rejecting does.
async fn get_json(
    http: &dyn HttpTransport,
    url: &str,
    token: &str,
    route_label: &str,
) -> Result<Value, String> {
    let response = http
        .send(HttpRequest {
            method: "GET",
            url: url.to_string(),
            headers: vec![("authorization".to_string(), format!("Bearer {token}"))],
            body: None,
        })
        .await
        .map_err(|err| err.to_string())?;
    if !response.ok() {
        return Err(format!("{route_label}: {}", response.status));
    }
    serde_json::from_slice(&response.body).map_err(|err| err.to_string())
}

/// `MachineInfoList.parse(...)`: every row, or nothing.
fn decode_machines(body: Value) -> Result<Vec<MachineInfo>, String> {
    let Value::Array(rows) = body else {
        return Err("relay /machines did not return an array".to_string());
    };
    rows.into_iter()
        .map(|row| serde_json::from_value::<MachineInfo>(row).map_err(|err| err.to_string()))
        .collect()
}

/// `RegistrySessionList.parse(...)`, with the `z.preprocess` that runs before it.
///
/// The migration is [`cadre_protocol::legacy::migrate_registry_session`] — a hand-port of
/// `relay.ts:69`'s preprocess, which serde has no equivalent for at any level. Forgetting to call
/// it is not a decode error; it is a *wrong answer*: a pre-`state` peer's row has no `state` key,
/// so it would take `.default("dead")` and every live human-started session on an older machine
/// would read as dead and writable.
fn decode_registry_sessions(body: Value) -> Result<Vec<RegistrySession>, String> {
    let Value::Array(rows) = body else {
        return Err("relay /machines/:id/sessions did not return an array".to_string());
    };
    rows.into_iter()
        .map(|row| {
            let migrated = cadre_protocol::legacy::migrate_registry_session(&row);
            serde_json::from_value::<RegistrySession>(migrated.into_owned())
                .map_err(|err| err.to_string())
        })
        .collect()
}

/// `GET /machines` — every machine this token can see.
///
/// # Errors
///
/// The relay was unreachable, answered non-2xx (`relay machines failed: <status>`, the
/// TypeScript's own wording), or sent a row that does not decode. The message is what
/// `cli.ts:1210` prints after `error: `.
pub async fn fetch_machines(
    http: &dyn HttpTransport,
    relay_url: &str,
    token: &str,
) -> Result<Vec<MachineInfo>, String> {
    let body = get_json(
        http,
        &relay_path(relay_url, "/machines"),
        token,
        "relay machines failed",
    )
    .await?;
    decode_machines(body)
}

/// Which machine owns `session_id`, or `None` if no machine this token can see does.
///
/// Online machines are asked first. The TypeScript sorts by `Number(b.online) - Number(a.online)`,
/// which is a **stable** descending sort on one boolean — so within each group the relay's own
/// ordering survives, and `sort_by_key` here is stable for the same reason. An unstable sort would
/// reorder the offline tail and change which machine a duplicated session id resolves to.
///
/// # Errors
///
/// As [`fetch_machines`], plus `relay sessions failed for <machineId>: <status>` for a per-machine
/// listing the relay refused. Note that this **aborts** rather than skipping the machine: a relay
/// that 403s one machine's session list makes the whole lookup fail, which is what the TypeScript
/// does and is why an unreachable machine is not silently treated as "does not own it".
/// The machine a session lives on, with the two facts a caller needs about it.
///
/// `online` is carried rather than dropped because the answer "machine B" is not actionable on its
/// own: a session whose machine has gone offline is still in the relay's registry, so the lookup
/// succeeds and the dial that follows reaches a relay room nobody is listening in. `cadre attach`
/// used to answer that with silence and exit 0 — see [`super::attach_verb`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionMachine {
    pub machine_id: String,
    /// The display name, for a message that names the machine a human recognises rather than an id.
    pub name: String,
    pub online: bool,
}

/// Ask again whether one machine is connected.
///
/// Only called when a refusal is about to be printed. [`resolve_session_machine`] reads `online` from
/// the `/machines` request it makes *before* walking each machine's session list, so by the time the
/// walk finishes that flag can be several round trips old — long enough for a daemon to have come
/// back. Refusing on it would then be a false refusal where the old code would have dialled
/// successfully. This does not close the race (nothing short of an acknowledgement from the machine
/// can), it narrows it from the whole fanout to one request, and it costs that request only on the
/// path that was already going to fail. (Raised by an independent review.)
pub async fn machine_is_online(
    http: &dyn HttpTransport,
    relay_url: &str,
    token: &str,
    machine_id: &str,
) -> Result<bool, String> {
    Ok(fetch_machines(http, relay_url, token)
        .await?
        .into_iter()
        .find(|machine| machine.machine_id == machine_id)
        .is_some_and(|machine| machine.online))
}

/// Max concurrent `/machines/{id}/sessions` requests per priority group in [`resolve_session_machine`].
const MAX_CONCURRENT_MACHINE_LOOKUPS: usize = 8;

/// Poll up to `MAX_CONCURRENT_MACHINE_LOOKUPS` machine checks concurrently in slice order and
/// short-circuit as soon as the ordered prefix decides a match or an error (without waiting for
/// slower tail machines).
async fn resolve_group_ordered<F>(futures: Vec<F>) -> Result<Option<usize>, String>
where
    F: std::future::Future<Output = Result<bool, String>>,
{
    let total = futures.len();
    let mut pending_futs: Vec<Option<std::pin::Pin<Box<F>>>> =
        futures.into_iter().map(|f| Some(Box::pin(f))).collect();
    let mut results: Vec<Option<Result<bool, String>>> = (0..total).map(|_| None).collect();
    let mut cursor = 0usize;
    let mut next_launch = 0usize;
    let mut in_flight = 0usize;

    std::future::poll_fn(|cx| loop {
        while in_flight < MAX_CONCURRENT_MACHINE_LOOKUPS && next_launch < total {
            let idx = next_launch;
            next_launch += 1;
            in_flight += 1;
            if let Some(fut) = pending_futs[idx].as_mut() {
                if let std::task::Poll::Ready(val) = fut.as_mut().poll(cx) {
                    results[idx] = Some(val);
                    pending_futs[idx] = None;
                    in_flight -= 1;
                }
            }
        }

        let mut progressed = false;
        for idx in cursor..next_launch {
            if let Some(fut) = pending_futs[idx].as_mut() {
                if let std::task::Poll::Ready(val) = fut.as_mut().poll(cx) {
                    results[idx] = Some(val);
                    pending_futs[idx] = None;
                    in_flight -= 1;
                    progressed = true;
                }
            }
        }

        while cursor < total {
            let Some(outcome) = results[cursor].take() else {
                break;
            };
            match outcome {
                Ok(true) => return std::task::Poll::Ready(Ok(Some(cursor))),
                Err(err) => return std::task::Poll::Ready(Err(err)),
                Ok(false) => {
                    cursor += 1;
                    progressed = true;
                }
            }
        }

        if cursor == total {
            return std::task::Poll::Ready(Ok(None));
        }
        if !progressed && (in_flight >= MAX_CONCURRENT_MACHINE_LOOKUPS || next_launch == total) {
            return std::task::Poll::Pending;
        }
    })
    .await
}

pub async fn resolve_session_machine(
    http: &dyn HttpTransport,
    relay_url: &str,
    token: &str,
    session_id: &str,
) -> Result<Option<SessionMachine>, String> {
    let machines = fetch_machines(http, relay_url, token).await?;
    let (online, offline): (Vec<_>, Vec<_>) = machines.into_iter().partition(|m| m.online);

    for group in [&online, &offline] {
        if group.is_empty() {
            continue;
        }
        let checks = group
            .iter()
            .map(|machine| async move {
                let url = relay_path(
                    relay_url,
                    &format!(
                        "/machines/{}/sessions",
                        encode_uri_component(&machine.machine_id)
                    ),
                );
                let body = get_json(
                    http,
                    &url,
                    token,
                    &format!("relay sessions failed for {}", machine.machine_id),
                )
                .await?;
                let sessions = decode_registry_sessions(body)?;
                Ok::<bool, String>(
                    sessions
                        .iter()
                        .any(|session| session.session_id == session_id),
                )
            })
            .collect();
        if let Some(idx) = resolve_group_ordered(checks).await? {
            let machine = &group[idx];
            return Ok(Some(SessionMachine {
                machine_id: machine.machine_id.clone(),
                name: machine.name.clone(),
                online: machine.online,
            }));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use cadre_archive::HttpResponse;
    use cadre_protocol::generated::{PathStyle, SessionState, Vendor};
    use std::sync::Mutex;

    const TIMESTAMP: &str = "2026-06-14T00:00:00.000Z";

    /// `fanout.test.ts`'s `fetchImpl`: a recorded call log and a canned body per URL suffix.
    struct StubRelay {
        routes: Vec<(&'static str, u16, Value)>,
        calls: Mutex<Vec<(String, Option<String>)>>,
    }

    impl StubRelay {
        fn new(routes: Vec<(&'static str, u16, Value)>) -> Self {
            Self {
                routes,
                calls: Mutex::new(Vec::new()),
            }
        }

        fn urls(&self) -> Vec<String> {
            self.calls
                .lock()
                .expect("calls")
                .iter()
                .map(|(url, _)| url.clone())
                .collect()
        }
    }

    #[async_trait]
    impl HttpTransport for StubRelay {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
            let auth = request
                .headers
                .iter()
                .find(|(name, _)| name == "authorization")
                .map(|(_, value)| value.clone());
            self.calls
                .lock()
                .expect("calls")
                .push((request.url.clone(), auth));
            let (_, status, body) = self
                .routes
                .iter()
                .find(|(suffix, _, _)| request.url.ends_with(suffix))
                .unwrap_or(&("", 200, Value::Null));
            let body = if body.is_null() {
                serde_json::json!([])
            } else {
                body.clone()
            };
            Ok(HttpResponse {
                status: *status,
                body: serde_json::to_vec(&body).expect("body"),
            })
        }
    }

    fn machine(id: &str, name: &str, online: bool) -> Value {
        serde_json::json!({ "machineId": id, "name": name, "online": online, "lastSeenAt": TIMESTAMP })
    }

    /// `fanout.test.ts`: "fetches machines with bearer auth and defaults missing capabilities".
    #[tokio::test]
    async fn fetches_machines_with_bearer_auth_and_defaults_missing_capabilities() {
        let stub = StubRelay::new(vec![(
            "/machines",
            200,
            serde_json::json!([
                machine("m-1", "alpha", true),
                { "machineId": "m-2", "name": "beta", "online": false, "lastSeenAt": TIMESTAMP, "capabilities": ["codex"] },
            ]),
        )]);
        // The trailing slash is the test's, and it is load-bearing: `relayPath` strips exactly one.
        let machines = fetch_machines(&stub, "http://relay.test/", "tok")
            .await
            .expect("machines");

        assert_eq!(machines.len(), 2);
        assert_eq!(machines[0].machine_id, "m-1");
        assert_eq!(machines[0].name, "alpha");
        assert!(machines[0].online);
        assert_eq!(machines[0].last_seen_at, TIMESTAMP);
        assert_eq!(
            machines[0].capabilities,
            Vec::<Vendor>::new(),
            "absent capabilities default to []"
        );
        assert_eq!(machines[1].capabilities, vec![Vendor::Codex]);

        assert_eq!(
            stub.calls.lock().expect("calls").clone(),
            vec![(
                "http://relay.test/machines".to_string(),
                Some("Bearer tok".to_string())
            )]
        );
    }

    /// **new.** A session whose machine has gone offline is still in the registry, so the lookup
    /// still finds it — and the caller has to be able to tell. Before `online` travelled with the
    /// answer, `cadre attach` dialled the offline machine, joined a room nobody was listening in,
    /// wrote nothing to either stream and exited 0.
    #[tokio::test]
    async fn a_session_on_an_offline_machine_resolves_and_says_the_machine_is_offline() {
        let stub = StubRelay::new(vec![
            (
                "/machines",
                200,
                serde_json::json!([machine("m-off", "the-nas", false)]),
            ),
            (
                "/machines/m-off/sessions",
                200,
                serde_json::json!([{
                    "sessionId": "s-stranded", "machineId": "m-off", "state": "alive",
                    "status": "running", "encryptedMeta": "opaque", "updatedAt": TIMESTAMP,
                }]),
            ),
        ]);
        let owner = resolve_session_machine(&stub, "http://relay.test", "tok", "s-stranded")
            .await
            .expect("lookup")
            .expect("the registry still holds the row");
        assert_eq!(owner.machine_id, "m-off");
        assert!(!owner.online, "and the caller must be able to see that");
        assert_eq!(
            owner.name, "the-nas",
            "named, so a refusal can say which machine to start"
        );
    }

    /// `fanout.test.ts`: "resolves a session owner by checking online machines before offline".
    #[tokio::test]
    async fn resolves_a_session_owner_by_checking_online_machines_before_offline_machines() {
        let stub = StubRelay::new(vec![
            (
                "/machines",
                200,
                serde_json::json!([
                    machine("m-off", "offline", false),
                    machine("m-on", "online", true)
                ]),
            ),
            (
                "/machines/m-on/sessions",
                200,
                serde_json::json!([{
                    "sessionId": "s-target", "machineId": "m-on", "state": "alive",
                    "status": "running", "encryptedMeta": "opaque", "updatedAt": TIMESTAMP,
                }]),
            ),
        ]);
        let owner = resolve_session_machine(&stub, "http://relay.test", "tok", "s-target")
            .await
            .expect("lookup");
        assert_eq!(
            owner.as_ref().map(|found| found.machine_id.as_str()),
            Some("m-on")
        );
        // The `online` flag travels with the answer now, because "machine B" is not actionable on
        // its own — see `SessionMachine`.
        assert_eq!(owner.map(|found| found.online), Some(true));
        // The offline machine is never asked, because the online one answered first.
        assert_eq!(
            stub.urls(),
            vec![
                "http://relay.test/machines",
                "http://relay.test/machines/m-on/sessions"
            ]
        );
    }

    /// `fanout.test.ts`: "returns null when no accessible machine owns the session", and the call
    /// order — which pins the online-before-offline **grouping**, not the sort's stability. See
    /// the test below for that.
    #[tokio::test]
    async fn returns_none_when_no_accessible_machine_owns_the_session() {
        let stub = StubRelay::new(vec![(
            "/machines",
            200,
            serde_json::json!([machine("m-a", "alpha", true), machine("m-b", "beta", false)]),
        )]);
        let owner = resolve_session_machine(&stub, "http://relay.test", "tok", "missing")
            .await
            .expect("lookup");
        assert_eq!(owner, None);
        assert_eq!(
            stub.urls(),
            vec![
                "http://relay.test/machines",
                "http://relay.test/machines/m-a/sessions",
                "http://relay.test/machines/m-b/sessions",
            ]
        );
    }

    /// `fanout.test.ts`: "throws on relay errors" — the message, verbatim.
    #[tokio::test]
    async fn a_relay_error_is_reported_with_the_status_the_typescript_names() {
        let stub = StubRelay::new(vec![(
            "/machines",
            500,
            serde_json::json!({ "error": "nope" }),
        )]);
        let err = fetch_machines(&stub, "http://relay.test", "tok")
            .await
            .expect_err("500");
        assert_eq!(err, "relay machines failed: 500");
    }

    /// The sort is **stable**, so machines with the same `online` keep the relay's order.
    ///
    /// Added after a review pointed out that the grouping test above could not tell a stable sort
    /// from an unstable one: with one online and one offline machine there are no equal keys for
    /// an unstable sort to reorder. Here there are four, in two groups of two, and the assertion
    /// is the order the *relay* listed them in — which is what decides which machine a duplicated
    /// session id resolves to.
    #[tokio::test]
    async fn machines_with_the_same_online_flag_keep_the_relays_order() {
        let stub = StubRelay::new(vec![(
            "/machines",
            200,
            serde_json::json!([
                machine("m-off-1", "off one", false),
                machine("m-on-1", "on one", true),
                machine("m-off-2", "off two", false),
                machine("m-on-2", "on two", true),
            ]),
        )]);
        let owner = resolve_session_machine(&stub, "http://relay.test", "tok", "missing")
            .await
            .expect("lookup");
        assert_eq!(owner, None);
        assert_eq!(
            stub.urls(),
            vec![
                "http://relay.test/machines",
                // Both online machines first, in the relay's order — not `m-on-2` first.
                "http://relay.test/machines/m-on-1/sessions",
                "http://relay.test/machines/m-on-2/sessions",
                // ...then both offline ones, also in the relay's order.
                "http://relay.test/machines/m-off-1/sessions",
                "http://relay.test/machines/m-off-2/sessions",
            ]
        );
    }

    /// A per-machine listing the relay refuses names the machine, and aborts rather than skipping.
    #[tokio::test]
    async fn a_refused_session_listing_names_the_machine_and_aborts_the_lookup() {
        let stub = StubRelay::new(vec![
            (
                "/machines",
                200,
                serde_json::json!([machine("m-a", "alpha", true)]),
            ),
            ("/machines/m-a/sessions", 403, serde_json::json!({})),
        ]);
        let err = resolve_session_machine(&stub, "http://relay.test", "tok", "s-1")
            .await
            .expect_err("403");
        assert_eq!(err, "relay sessions failed for m-a: 403");
    }

    /// **The looseness this module exists for.** Every one of these must SURVIVE — the row parses
    /// and `pathStyle` comes back absent — because the alternative is that one machine running a
    /// newer build takes the whole roster down.
    ///
    /// Measured against the built `@cadre/protocol` before it was written:
    /// `"plan9"`, `123`, `null`, `{}`, `[]` and `true` all parse and all yield `undefined`.
    #[tokio::test]
    async fn an_unreadable_path_style_is_dropped_and_the_machine_survives() {
        for odd in [
            serde_json::json!("plan9"),
            serde_json::json!(123),
            serde_json::json!(null),
            serde_json::json!({}),
            serde_json::json!([]),
            serde_json::json!(true),
        ] {
            let mut row = machine("m-1", "alpha", true);
            row.as_object_mut()
                .expect("object")
                .insert("pathStyle".into(), odd.clone());
            let stub = StubRelay::new(vec![("/machines", 200, Value::Array(vec![row]))]);
            let machines = fetch_machines(&stub, "http://relay.test", "tok")
                .await
                .unwrap_or_else(|err| panic!("pathStyle {odd} must not sink the row: {err}"));
            assert_eq!(machines.len(), 1, "{odd}");
            assert_eq!(machines[0].path_style, None, "{odd}");
        }
    }

    /// The other half of the same field: a value this build *does* understand still arrives.
    /// Without this, "tolerate everything" would be indistinguishable from "discard everything".
    #[tokio::test]
    async fn a_path_style_this_build_understands_is_kept() {
        for (wire, want) in [("windows", PathStyle::Windows), ("posix", PathStyle::Posix)] {
            let mut row = machine("m-1", "alpha", true);
            row.as_object_mut()
                .expect("object")
                .insert("pathStyle".into(), Value::String(wire.into()));
            let stub = StubRelay::new(vec![("/machines", 200, Value::Array(vec![row]))]);
            let machines = fetch_machines(&stub, "http://relay.test", "tok")
                .await
                .expect("machines");
            assert_eq!(machines[0].path_style, Some(want));
        }
    }

    /// This test used to assert the opposite, and that is the point of it.
    ///
    /// A hand-written shim here reproduced `pathStyle`'s `.catch(undefined)` because the generated
    /// type refused an unknown value and took the whole `/machines` row down with it. The shim
    /// carried a tripwire — "if a future artifact ever gains `.catch()` semantics this goes red and
    /// the shim can be deleted deliberately" — and that is exactly what happened: #134 gave the
    /// generated Rust `optional_degrading`, the tripwire fired on the first build that saw it, and
    /// the shim was deleted.
    ///
    /// Kept, inverted, because the reason for the shim outlives the shim: a row whose `pathStyle`
    /// this build has never heard of must still parse. If the artifact ever loses that again, this
    /// goes red and says which of the two mechanisms to restore.
    #[test]
    fn the_generated_type_now_degrades_an_unreadable_path_style_by_itself() {
        let row = |style: Value| {
            serde_json::json!({
                "machineId": "m-1", "name": "alpha", "online": true,
                "lastSeenAt": TIMESTAMP, "pathStyle": style,
            })
        };
        for odd in [
            serde_json::json!("plan9"),
            serde_json::json!(123),
            serde_json::json!(null),
        ] {
            let parsed =
                serde_json::from_value::<MachineInfo>(row(odd.clone())).unwrap_or_else(|err| {
                    panic!("the generated type must degrade {odd}, not refuse it: {err}")
                });
            assert_eq!(
                parsed.path_style, None,
                "{odd} must degrade to absent, not to a value"
            );
        }
    }

    /// Unknown keys are stripped, never rejected — the additive-compatibility policy in one test.
    #[tokio::test]
    async fn an_unknown_key_is_dropped_rather_than_refused() {
        let mut row = machine("m-1", "alpha", true);
        row.as_object_mut()
            .expect("object")
            .insert("somethingNew".into(), serde_json::json!(1));
        let stub = StubRelay::new(vec![("/machines", 200, Value::Array(vec![row]))]);
        let machines = fetch_machines(&stub, "http://relay.test", "tok")
            .await
            .expect("machines");
        assert_eq!(machines.len(), 1);
    }

    /// Where zod is genuinely strict, this is strict too. Each of these takes the **whole**
    /// response down, and that is parity rather than a defect: `Vendor` has no `.catch()`, so one
    /// machine advertising a vendor this build has never heard of is a hard refusal on both sides.
    #[tokio::test]
    async fn the_closed_enums_and_the_null_rules_refuse_exactly_where_zod_refuses() {
        let cases: [(&str, Value); 4] = [
            // `capabilities: z.array(Vendor).default([])` — a `null` is not a default trigger.
            ("capabilities", serde_json::json!(null)),
            // ...and `Vendor` is closed. (`gemini` used to be the example here and is now a
            // member — D11 — so the example moved to a vendor CADRE really has never heard of.
            // The property under test is the closedness, not which name happens to be outside.)
            ("capabilities", serde_json::json!(["claude", "goose"])),
            // `adapters: z.array(MachineCapability).optional()` — `.optional()` rejects a `null`.
            ("adapters", serde_json::json!(null)),
            // `MachineCapability` needs both `vendor` and `mode`.
            ("adapters", serde_json::json!([{ "vendor": "claude" }])),
        ];
        for (key, value) in cases {
            let mut row = machine("m-1", "alpha", true);
            row.as_object_mut()
                .expect("object")
                .insert(key.into(), value.clone());
            let stub = StubRelay::new(vec![("/machines", 200, Value::Array(vec![row]))]);
            assert!(
                fetch_machines(&stub, "http://relay.test", "tok")
                    .await
                    .is_err(),
                "{key}={value} must refuse, as zod does"
            );
        }
    }

    /// `adapters: []` is a real statement and is distinct from an absent `adapters`
    /// (`binding.ts:53`). A `#[serde(default)] Vec<_>` would have collapsed the two.
    #[tokio::test]
    async fn a_present_but_empty_adapters_is_kept_apart_from_an_absent_one() {
        let mut row = machine("m-1", "alpha", true);
        row.as_object_mut()
            .expect("object")
            .insert("adapters".into(), serde_json::json!([]));
        let stub = StubRelay::new(vec![("/machines", 200, Value::Array(vec![row]))]);
        let present = fetch_machines(&stub, "http://relay.test", "tok")
            .await
            .expect("machines");
        assert_eq!(present[0].adapters, Some(Vec::new()));

        let stub = StubRelay::new(vec![(
            "/machines",
            200,
            Value::Array(vec![machine("m-1", "a", true)]),
        )]);
        let absent = fetch_machines(&stub, "http://relay.test", "tok")
            .await
            .expect("machines");
        assert_eq!(absent[0].adapters, None);
    }

    /// **The one place this port is knowingly *looser* than the TypeScript**, measured rather
    /// than merely asserted in a comment.
    ///
    /// `MachineId` is `z.string().min(1)`, so zod refuses `machineId: ""` and — because
    /// `fetchMachines` parses an array with `.parse` — the whole `/machines` response with it.
    /// `cadre-protocol` generates `MachineId = String`, which accepts it, and the crate leaves
    /// `minLength` to a separate validator by design.
    ///
    /// The consequence is concrete, which is why it is pinned: an empty machine id reaches
    /// [`resolve_session_machine`] and produces `GET /machines//sessions`. Not corrected here,
    /// because enforcing `min(1)` at this one call site would leave the other forty schemas in
    /// the crate disagreeing with it — the fix belongs in the artifact both sides are generated
    /// from. This test is the record that the divergence is known and bounded.
    #[tokio::test]
    async fn an_empty_machine_id_is_accepted_here_where_zod_refuses_the_whole_response() {
        let stub = StubRelay::new(vec![
            (
                "/machines",
                200,
                serde_json::json!([machine("", "nameless", true)]),
            ),
            ("/machines//sessions", 200, serde_json::json!([])),
        ]);
        let machines = fetch_machines(&stub, "http://relay.test", "tok")
            .await
            .expect("machines");
        assert_eq!(
            machines[0].machine_id, "",
            "zod would have refused this row and the array"
        );

        let owner = resolve_session_machine(&stub, "http://relay.test", "tok", "s-1")
            .await
            .expect("lookup");
        assert_eq!(owner, None);
        assert_eq!(
            stub.urls().last().map(String::as_str),
            Some("http://relay.test/machines//sessions"),
            "the empty id reaches the URL, which is the observable cost of the looseness"
        );
    }

    /// One bad row aborts the whole call. `.parse`, not `.safeParse` — so a roster with one
    /// undecodable machine is an error, not a shorter roster.
    #[tokio::test]
    async fn one_undecodable_row_takes_the_whole_response_down() {
        let stub = StubRelay::new(vec![(
            "/machines",
            200,
            serde_json::json!([machine("m-1", "alpha", true), { "machineId": "m-2" }]),
        )]);
        assert!(fetch_machines(&stub, "http://relay.test", "tok")
            .await
            .is_err());
    }

    /// **The second looseness**, and the one a pattern-match would get backwards.
    ///
    /// `RegistrySession` runs a `z.preprocess` that maps a pre-`state` peer's legacy `class` onto
    /// `state`. The surprising row is the third: an **unrecognised** class falls to the
    /// *app-managed* branch and becomes `alive`, not to the `dead` default. A port that wrote
    /// `"human-started" | "app-managed" | _ => dead` would mark other people's live sessions dead
    /// and writable.
    #[tokio::test]
    async fn a_legacy_class_is_migrated_to_a_state_including_the_unrecognised_case() {
        let cases: [(Value, &str, SessionState); 5] = [
            (
                serde_json::json!("human-started"),
                "running",
                SessionState::Occupied,
            ),
            (
                serde_json::json!("human-started"),
                "ended",
                SessionState::Dead,
            ),
            (
                serde_json::json!("app-managed"),
                "running",
                SessionState::Alive,
            ),
            (
                serde_json::json!("whatever"),
                "running",
                SessionState::Alive,
            ),
            (
                serde_json::json!("app-managed"),
                "ended",
                SessionState::Dead,
            ),
        ];
        for (class, status, want) in cases {
            let row = serde_json::json!({
                "sessionId": "s-1", "machineId": "m-1", "class": class, "status": status,
                "encryptedMeta": "opaque", "updatedAt": TIMESTAMP,
            });
            let decoded = decode_registry_sessions(Value::Array(vec![row])).expect("legacy row");
            assert_eq!(decoded[0].state, want, "class={class} status={status}");
        }
    }

    /// The asymmetry that goes with it: an unknown *legacy* class degrades, an unknown *new*
    /// `state` refuses. And a row with neither takes the `.default("dead")`.
    #[test]
    fn an_unknown_new_state_refuses_where_an_unknown_legacy_class_degraded() {
        let row = |extra: Value| {
            let mut base = serde_json::json!({
                "sessionId": "s-1", "machineId": "m-1", "status": "running",
                "encryptedMeta": "opaque", "updatedAt": TIMESTAMP,
            });
            if let (Some(object), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
                for (key, value) in extra {
                    object.insert(key.clone(), value.clone());
                }
            }
            Value::Array(vec![base])
        };
        assert!(decode_registry_sessions(row(serde_json::json!({ "state": "zombie" }))).is_err());
        assert_eq!(
            decode_registry_sessions(row(serde_json::json!({}))).expect("neither state nor class")
                [0]
            .state,
            SessionState::Dead,
            "the .default(\"dead\") applies only when there is no class to migrate"
        );
        // `class` *and* `state` both present: `state` wins and `class` is ignored.
        assert_eq!(
            decode_registry_sessions(row(
                serde_json::json!({ "state": "alive", "class": "human-started" })
            ))
            .expect("both")[0]
                .state,
            SessionState::Alive
        );
    }

    #[test]
    fn one_trailing_slash_is_stripped_and_only_one() {
        assert_eq!(
            relay_path("http://relay.test", "/machines"),
            "http://relay.test/machines"
        );
        assert_eq!(
            relay_path("http://relay.test/", "/machines"),
            "http://relay.test/machines"
        );
        assert_eq!(
            relay_path("http://relay.test//", "/machines"),
            "http://relay.test//machines"
        );
    }

    #[test]
    fn a_machine_id_is_escaped_the_way_encode_uri_component_escapes_it() {
        assert_eq!(encode_uri_component("m-1"), "m-1");
        assert_eq!(encode_uri_component("a/b c"), "a%2Fb%20c");
        // The five characters RFC 3986 escapes and `encodeURIComponent` does not.
        assert_eq!(encode_uri_component("!'()*"), "!'()*");
        assert_eq!(encode_uri_component("é"), "%C3%A9");
    }
}
