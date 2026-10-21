//! **Asking a provider endpoint which models it serves**, which is the only thing in CADRE that
//! learns a model id from the party that will actually refuse it.
//!
//! # The measurement this module exists for
//!
//! CADRE has two sources of model ids and, against a proxied endpoint, both are wrong:
//!
//! - [`cadre_protocol::builtin_models::BUILTIN_MODELS`] is the **vendor's** published catalogue;
//! - the harvest ([`cadre_adapter::models`]) is what the **vendor CLI** advertises.
//!
//! Neither has ever spoken to the endpoint a [`cadre_protocol::generated::ProviderProfile`] names.
//! Measured 2026-08-27 against the endpoint in this machine's `ANTHROPIC_BASE_URL`: it serves 22
//! models, of which the only Claude ids are `claude-fable-5` and `claude-opus-5`. Four of the
//! floor's five Claude ids are not served there at all, and `claude-opus-5` — which is — appears in
//! no table CADRE ships. A live spawn agreed: `claude-fable-5` answers while `claude-opus-4-8` and
//! `sonnet` are refused as *"may not exist or you may not have access"*.
//!
//! # What this is not
//!
//! **Not a validation.** `set_model("no-such-model-xyz")` answers `{"subtype":"success"}` on claude
//! 2.1.218 and only the turn fails, and an aggregating proxy may route an id it never advertised.
//! So a discovered list is *what the endpoint reported*, both directions: a listed id can still
//! fail and an unlisted one can still work. Every sentence this module and its page produce is
//! worded that way.
//!
//! **Not a writer.** [`discover`] performs one `GET` and returns what it read. Storing the ids is a
//! separate, ordinary `machine.providers.write` under #419's `expectedVersion`, so the
//! compare-and-swap stays the only thing that ever writes `providers.json` and there is no partial
//! state a failed fetch could leave behind. Nothing here touches a vendor's own files either — this
//! module opens no file at all.
//!
//! **Not on any critical path.** It runs when a person presses a button. No spawn, no boot and no
//! page render is ever behind a request to a third-party host; that is the same rule the harvest
//! keeps, and the reason discovery is its own command rather than a widening of the page's read.
//!
//! # Credential hygiene, which is the whole risk surface
//!
//! The profile's token authenticates the request and **must not leave this process**. Two rules
//! enforce it, and [`tests::no_failure_message_can_carry_the_token`] is the fence:
//!
//! - the token is a **header value** and never part of a URL, so nothing that formats a URL can
//!   carry it;
//! - no message this module produces interpolates a transport error, a response body or the token.
//!   The transport's own errors name the URL (`cadred::http`), and a base URL may legitimately
//!   carry `user:pass@` userinfo or a signed query — so every URL that reaches a message goes
//!   through [`cadre_protocol::binding::redact_endpoint`] first, and response bodies are dropped
//!   entirely rather than quoted. A proxy's error page is somebody else's text on a frame that
//!   crosses a relay and lands in a DOM.
//!
//! # `Authorization: Bearer`, and why that one
//!
//! Both spellings work against the endpoint this was developed on (verified 2026-08-27: `Bearer`
//! and `x-api-key` each return the same 22 models, and no auth returns 401). The choice is
//! `Authorization: Bearer` because it is **the header the credential is already being used as**:
//! `cadred::providers::default_token_env_name` stores a claude profile's token in
//! `ANTHROPIC_AUTH_TOKEN`, which Claude Code sends as `Authorization: Bearer`, and
//! `OPENAI_API_KEY` is a bearer token to the OpenAI API too. So a 401 here predicts a 401 at turn
//! time, which is the only way this probe can be *diagnostic* rather than merely informative.
//!
//! **There is no fallback to the other spelling.** A 401 is reported as wrong auth, naming the
//! header that was used, and the request is not repeated — re-sending a credential to a host that
//! has just rejected it is how one wrong guess becomes two exposures.

use cadre_archive::{HttpRequest, HttpTransport};

/// The one HTTP client discovery uses, for the life of the process.
///
/// # Why a `OnceLock` here rather than a field on the two hosts
///
/// [`crate::http::DaemonHttpTransport`] resolves the platform trust store **lazily and once per
/// transport**, which its own header explains at length. Constructing one per command would re-walk
/// ~150 anchors on every button press and, worse, could answer differently between two presses.
/// Constructing one per *host* would mean a new argument on `DaemonHost::new` and on
/// `RelayModelsHost::new` and a wiring line in `daemon.rs` — three edits whose only purpose is to
/// hand two call sites the same process-wide object.
///
/// It is still **lazy**: a daemon on which nobody presses the button never builds a client and
/// never reads a trust store, which is the property `crate::lib`'s idle-footprint measurement
/// depends on.
///
/// The policy is the platform one, deliberately and with no seam to widen it: a provider endpoint
/// is a third-party host on the public internet, and "trust this extra root" is a development
/// affordance for a *relay*, not for somebody's gateway.
pub fn shared_transport() -> &'static crate::http::DaemonHttpTransport {
    static TRANSPORT: std::sync::OnceLock<crate::http::DaemonHttpTransport> =
        std::sync::OnceLock::new();
    TRANSPORT.get_or_init(crate::http::DaemonHttpTransport::new)
}

/// How long one discovery may take, handshake included.
///
/// Much shorter than `crate::http::REQUEST_TIMEOUT`'s 30s, and deliberately: an archive chunk
/// registration is a background retry, while this is a person waiting on a button. A gateway that
/// has not answered in ten seconds is not going to make the page feel responsive by answering in
/// twenty.
const DISCOVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The most ids one discovery may return.
///
/// [`crate::providers::MAX_MODELS_PER_PROFILE`], because the answer's only destination is a
/// profile's `models` and a list this module returned that the write would then truncate would make
/// the page promise something it cannot store. An aggregator serving hundreds of ids is not
/// hypothetical, which is why [`Discovered::reported`] exists beside the capped list.
const MAX_DISCOVERED: usize = crate::providers::MAX_MODELS_PER_PROFILE;

/// The longest model id this module will carry.
///
/// The same rule `cadre_adapter::models::is_wire_safe` applies, and applied the same way: an id is
/// a **key**, so half of one is a different model and an over-long or control-carrying id is
/// **dropped** rather than truncated. This is a third party's JSON; nothing has versioned it.
const MAX_ID_BYTES: usize = 256;

/// One model an endpoint named.
///
/// **The label is new and the id is not**, which is the whole shape of this struct: a profile's
/// `models` field stores ids alone and always has, while the machine's model advertisement carries
/// a `label` that a picker shows (`cadre_protocol::generated::MachineModel`). Discovery feeds both
/// now, so it has to read both — and where an endpoint offers no name the id is the label, exactly
/// as `cadre_adapter::models::claude_models_from_initialize` falls back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiscoveredModel {
    pub id: String,
    /// The endpoint's own display name, when it offers one. See [`ids_from`] for the three
    /// spellings that are read and why there is no fourth.
    pub label: Option<String>,
}

/// What an endpoint said, once.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Discovered {
    /// The URL that was asked, **redacted**. Shown to the person who pressed the button.
    pub endpoint: String,
    /// The models the endpoint named, in its order, deduplicated, filtered and capped.
    pub models: Vec<DiscoveredModel>,
    /// How many ids it named **before** the cap and the filter, so a truncated answer says so.
    pub reported: usize,
}

impl Discovered {
    /// The ids alone, for the caller that stores a profile's `models` list.
    #[must_use]
    pub fn ids(&self) -> Vec<String> {
        self.models.iter().map(|model| model.id.clone()).collect()
    }
}

/// Why a discovery produced nothing — **one variant per thing a person could do about it**.
///
/// A single "it did not work" would be the defect this whole feature is a reaction to: `/v1/models`
/// is conventional rather than universal, so "this endpoint does not offer a model list" and "your
/// token is wrong" and "the gateway is down" are three different afternoons.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DiscoveryFailure {
    /// The profile stores no base URL, so there is no endpoint to ask.
    ///
    /// A **refusal rather than a fall back to the vendor's own API**: a profile exists to name
    /// somebody else's endpoint, and asking `api.anthropic.com` because this profile named nothing
    /// would be a request to a host the user has not configured here.
    NoEndpoint,
    /// The base URL is not an `http(s)` URL, so nothing can be built from it.
    NotHttp,
    /// The base URL carries a query string or a fragment.
    ///
    /// Refused rather than guessed at, because a signed-query gateway keeps its credential *in* the
    /// query and there is no correct place to splice `/v1/models` into that. Fabricating a URL with
    /// the credential in the wrong half would send it somewhere nobody chose.
    NotAPath,
    /// The request did not complete: DNS, refused connection, TLS, a configured proxy.
    Unreachable,
    /// It did not answer inside [`DISCOVERY_TIMEOUT`].
    TimedOut,
    /// 401 or 403 — **wrong auth, not "no models"**. The distinction is the whole point of having a
    /// variant: an empty list here would tell somebody their endpoint serves nothing.
    Unauthorized { status: u16 },
    /// 404 — this endpoint does not implement the convention.
    NotFound,
    /// Any other non-2xx. The status and **not the body**, which is a third party's text.
    HttpStatus { status: u16 },
    /// A 2xx whose body is not JSON — an HTML error page, most often.
    NotJson,
    /// JSON of a shape this module does not recognise. See [`ids_from`].
    Unrecognised,
    /// A recognised shape naming no usable id. Distinct from [`Self::Unrecognised`] because the
    /// endpoint *answered the question*, and "it says it serves nothing" is a fact about the
    /// endpoint rather than about CADRE's parser.
    Empty,
}

impl DiscoveryFailure {
    /// The sentence a client is shown, with the endpoint named where naming it helps.
    ///
    /// **`endpoint` is expected to be redacted already** — [`discover`] passes only redacted URLs,
    /// and [`tests::no_failure_message_can_carry_the_token`] is the fence over the whole set.
    #[must_use]
    pub fn message(&self, endpoint: &str) -> String {
        match self {
            Self::NoEndpoint => "this profile stores no base URL, so there is no endpoint to ask; \
                 add one and try again"
                .to_string(),
            Self::NotHttp => format!(
                "{endpoint} is not an http:// or https:// URL, so CADRE cannot ask it for a model \
                 list"
            ),
            Self::NotAPath => format!(
                "{endpoint} carries a query string or a fragment, and CADRE will not guess where a \
                 /v1/models path belongs in one; ask this endpoint by hand and add the ids yourself"
            ),
            Self::Unreachable => format!("{endpoint} could not be reached from this machine"),
            Self::TimedOut => format!(
                "{endpoint} did not answer within {}s",
                DISCOVERY_TIMEOUT.as_secs()
            ),
            // Names the header, because the commonest cause is an endpoint that wants the *other*
            // spelling and a person cannot work that out from "unauthorized".
            Self::Unauthorized { status } => format!(
                "{endpoint} refused this profile's credential with HTTP {status}; CADRE sends it as \
                 an Authorization: Bearer header, which is how a session sends it too, so this is \
                 the wrong token or the wrong header for this endpoint rather than an endpoint with \
                 no models"
            ),
            Self::NotFound => format!(
                "{endpoint} answered HTTP 404, so this endpoint does not offer a model list; add \
                 the ids you use by hand"
            ),
            Self::HttpStatus { status } => format!("{endpoint} answered HTTP {status}"),
            Self::NotJson => {
                format!("{endpoint} answered with something that is not JSON, so nothing was read")
            }
            Self::Unrecognised => format!(
                "{endpoint} answered with JSON in a shape CADRE does not recognise; it expects a \
                 data array of objects carrying an id"
            ),
            Self::Empty => format!("{endpoint} answered without naming a single model id"),
        }
    }
}

/// The **model-list URL** for a profile's base URL, or why one cannot be built.
///
/// # The two shapes in the wild, and the one rule that serves both
///
/// A base URL either has a path or it does not:
///
/// - `https://api.anthropic.com` and `http://192.168.1.1:18789` name a host and nothing else. The
///   model list is at `/v1/models`, which is Anthropic's and OpenAI's spelling alike.
/// - `https://api.openai.com/v1` and `https://gw.example/api/v3` name the API root already. The
///   model list is `models` **under that root** — appending `/v1/models` to the first would produce
///   `/v1/v1/models`.
///
/// So: an empty path takes `/v1/models`, and any other path takes `/models`. That is one rule
/// rather than a special case for `/v1`, and it is why a gateway mounted at `/api/v3` works without
/// this function knowing anything about version segments.
///
/// A trailing slash is trimmed first, so `https://gw.example/v1/` and `https://gw.example/v1` are
/// the same endpoint — they are, and a `//models` would 404 on several gateways.
pub fn models_url(base_url: &str) -> Result<String, DiscoveryFailure> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(DiscoveryFailure::NoEndpoint);
    }
    // Checked here as well as in the transport so the *refusal* can say which URL and which scheme,
    // rather than surfacing a transport error that would have to be redacted and reworded anyway.
    let rest = match base.strip_prefix("https://") {
        Some(rest) => rest,
        None => base
            .strip_prefix("http://")
            .ok_or(DiscoveryFailure::NotHttp)?,
    };
    if rest.is_empty() {
        return Err(DiscoveryFailure::NotHttp);
    }
    // A query or a fragment anywhere in the authority-or-path is refused rather than spliced. See
    // `DiscoveryFailure::NotAPath`.
    if rest.contains(['?', '#']) {
        return Err(DiscoveryFailure::NotAPath);
    }
    let has_path = rest
        .split_once('/')
        .is_some_and(|(_, path)| !path.is_empty());
    Ok(if has_path {
        format!("{base}/models")
    } else {
        format!("{base}/v1/models")
    })
}

/// Ask one endpoint what it serves.
///
/// `token` is used as `Authorization: Bearer` and appears nowhere else — see the module header for
/// why that spelling and why there is no fallback to the other one. `None` sends the request
/// unauthenticated, which is the honest thing to do for a profile with no token stored: an endpoint
/// that needs one answers 401, and 401 is reported as wrong auth either way.
pub async fn discover(
    transport: &dyn HttpTransport,
    base_url: &str,
    token: Option<&str>,
) -> Result<Discovered, (DiscoveryFailure, String)> {
    discover_ranked(transport, base_url, token, &|_| 0).await
}

/// [`discover`], keeping the ids `rank` puts first when the endpoint serves more than the cap.
///
/// The answer is stably sorted by `rank` (lowest first) **before** [`MAX_DISCOVERED`] cuts it, so
/// the endpoint's own order holds within a rank. The vendor harvest ranks an engine's own models
/// first (#1373): an aggregator listing sixty-four Claude ids before `gpt-5` must still fill the
/// Codex list, and the cap should cut the cross-vendor tail rather than the engine's own models.
pub async fn discover_ranked(
    transport: &dyn HttpTransport,
    base_url: &str,
    token: Option<&str>,
    rank: &(dyn Fn(&str) -> u8 + Sync),
) -> Result<Discovered, (DiscoveryFailure, String)> {
    let base_redacted = cadre_protocol::binding::redact_endpoint(base_url).into_owned();
    let url = match models_url(base_url) {
        Ok(url) => url,
        // The *base* URL in the message, because that is the string the person typed and the one
        // they have to fix. Redacted, like every other endpoint leaving this daemon.
        Err(failure) => return Err((failure, base_redacted)),
    };
    let redacted = cadre_protocol::binding::redact_endpoint(&url).into_owned();
    let mut headers = Vec::new();
    if let Some(token) = token.map(str::trim).filter(|token| !token.is_empty()) {
        headers.push(("authorization".to_string(), format!("Bearer {token}")));
    }
    let request = HttpRequest {
        method: "GET",
        url,
        headers,
        body: None,
    };
    let response = match tokio::time::timeout(DISCOVERY_TIMEOUT, transport.send(request)).await {
        Err(_) => return Err((DiscoveryFailure::TimedOut, redacted)),
        // **The transport's error is discarded, not wrapped.** It interpolates the URL it was given
        // — un-redacted — and a base URL may carry `user:pass@` userinfo. There is nothing in it a
        // person can act on that `Unreachable` does not already say.
        Ok(Err(_)) => return Err((DiscoveryFailure::Unreachable, redacted)),
        Ok(Ok(response)) => response,
    };
    let failure = match response.status {
        200..=299 => None,
        status @ (401 | 403) => Some(DiscoveryFailure::Unauthorized { status }),
        404 => Some(DiscoveryFailure::NotFound),
        status => Some(DiscoveryFailure::HttpStatus { status }),
    };
    if let Some(failure) = failure {
        return Err((failure, redacted));
    }
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&response.body) else {
        return Err((DiscoveryFailure::NotJson, redacted));
    };
    let (models, reported) = match ids_from(&value, rank) {
        Some(pair) => pair,
        None => return Err((DiscoveryFailure::Unrecognised, redacted)),
    };
    if models.is_empty() {
        return Err((DiscoveryFailure::Empty, redacted));
    }
    Ok(Discovered {
        endpoint: redacted,
        models,
        reported,
    })
}

/// The ids in a `/v1/models` body, and how many were named, or `None` for a shape not recognised.
///
/// # One shape, and why not three
///
/// `{"data": [{"id": "…"}, …]}` is what OpenAI serves, what Anthropic serves, and what every
/// gateway that imitates either serves — including the aggregator this feature was measured
/// against, which fronts both families behind one Anthropic-shaped API. Google's Generative
/// Language API answers `{"models": [{"name": "models/…"}]}` at a different path
/// (`/v1beta/models`), and that is deliberately **not** parsed here: a gemini profile pointed at it
/// gets [`DiscoveryFailure::Unrecognised`] and nothing is stored, which is the clean degradation
/// this feature promises. Guessing at a second shape would mean guessing at a second path too, and
/// a wrong guess about *where* to send a credential is a worse failure than an honest refusal.
///
/// Every element is filtered rather than the list refused, exactly as
/// `cadre_adapter::models::claude_models_from_initialize` does and for the same reason: this is a
/// third party's JSON, so an entry CADRE cannot read must cost that entry and not the answer.
///
/// **Duplicates are folded.** An aggregator that lists a model once per upstream would otherwise
/// spend the profile's cap on one id.
///
/// # The label, and the three spellings read for it
///
/// `display_name` is Anthropic's (`GET /v1/models` on `api.anthropic.com`), `displayName` is what
/// codex's own `model/list` uses and what several gateways copy, and `name` is the OpenAI-shaped
/// convention. All three are read, first one wins, because a menu row with a name beside its id is
/// the difference between this list and a wall of slugs — and there is no cost to trying: an entry
/// with none of them keeps the id as its label.
///
/// **Not `object`, not `owned_by`, not `type`.** Those name the *kind* of thing rather than the
/// model, and rendering `"model"` as a display name in a picker would be worse than the id.
fn ids_from(
    value: &serde_json::Value,
    rank: &(dyn Fn(&str) -> u8 + Sync),
) -> Option<(Vec<DiscoveredModel>, usize)> {
    let entries = value.get("data")?.as_array()?;
    // Every distinct id first, then ranked and cut: see [`discover_ranked`]. Bounded by the body
    // already in memory, so holding the references costs nothing the parse did not.
    let mut ids: Vec<(u8, &serde_json::Value, &str)> = Vec::new();
    /*
      **The duplicate check reads this set, and the difference from checking the kept list is a
      bug an independent review found.**

      The kept list stops at `MAX_DISCOVERED`, so a repeat of an id that arrived *past* the cap
      would not be found in it — and `reported` would count that one id twice. On an aggregator
      listing a model once per upstream, which is exactly the case the cap exists for, the page
      would then name a number larger than the number of distinct ids the endpoint served. This set
      is unbounded by the cap, which is what makes `reported` mean "how many distinct ids it named"
      rather than "how many lines CADRE happened to keep".
    */
    let mut seen: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for entry in entries {
        let Some(id) = entry
            .get("id")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
        else {
            continue;
        };
        if id.is_empty() || id.len() > MAX_ID_BYTES || id.chars().any(char::is_control) {
            continue;
        }
        // A repeat is not a second model, whichever side of the cap it lands on.
        if !seen.insert(id) {
            continue;
        }
        ids.push((rank(id), entry, id));
    }
    let reported = seen.len();
    // Stable, so the endpoint's own order holds within a rank.
    ids.sort_by_key(|(rank, _, _)| *rank);
    let mut models: Vec<DiscoveredModel> = Vec::new();
    for (_, entry, id) in ids.into_iter().take(MAX_DISCOVERED) {
        // The same bound and the same drop-rather-than-truncate rule the id gets, minus the
        // consequence: an unusable *label* costs the label and the id becomes it, because a row
        // is still selectable without a pretty name. `cadre_adapter::models` makes exactly this
        // split between an id and the strings that decorate it.
        let label = ["display_name", "displayName", "name"]
            .into_iter()
            .filter_map(|key| entry.get(key).and_then(serde_json::Value::as_str))
            .map(str::trim)
            .find(|name| {
                !name.is_empty()
                    && name.len() <= MAX_ID_BYTES
                    && !name.chars().any(char::is_control)
            })
            .map(str::to_string);
        models.push(DiscoveredModel {
            id: id.to_string(),
            label,
        });
    }
    Some((models, reported))
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_archive::{ArchiveError, HttpResponse};

    /// A transport that answers from a script and records what it was asked.
    ///
    /// A double rather than a live server for everything but the `live_model_discovery` test: the
    /// failure modes worth pinning (an HTML error page, a 404, a shape nobody recognises) are
    /// exactly the ones no real endpoint will produce on demand.
    struct Fake {
        response: std::sync::Mutex<Option<Result<HttpResponse, ArchiveError>>>,
        seen: std::sync::Mutex<Vec<HttpRequest>>,
        /// Never answer, so the timeout is reachable without a ten-second test.
        hang: bool,
    }

    impl Fake {
        fn answering(status: u16, body: &str) -> Self {
            Self {
                response: std::sync::Mutex::new(Some(Ok(HttpResponse {
                    status,
                    body: body.as_bytes().to_vec(),
                }))),
                seen: std::sync::Mutex::new(Vec::new()),
                hang: false,
            }
        }

        fn failing() -> Self {
            Self {
                response: std::sync::Mutex::new(Some(Err(ArchiveError::Transport(
                    // Deliberately carrying a secret-looking URL: the point of the fence below is
                    // that nothing from this string reaches a message.
                    "https://key:s3cret-token@gw.example/v1/models: connection refused".to_string(),
                )))),
                seen: std::sync::Mutex::new(Vec::new()),
                hang: false,
            }
        }

        fn hanging() -> Self {
            Self {
                response: std::sync::Mutex::new(None),
                seen: std::sync::Mutex::new(Vec::new()),
                hang: true,
            }
        }

        fn requests(&self) -> Vec<HttpRequest> {
            self.seen.lock().expect("lock").clone()
        }
    }

    #[async_trait::async_trait]
    impl HttpTransport for Fake {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse, ArchiveError> {
            self.seen.lock().expect("lock").push(request);
            if self.hang {
                // Longer than DISCOVERY_TIMEOUT, but this runs under `start_paused` so no wall
                // clock is spent.
                tokio::time::sleep(std::time::Duration::from_secs(600)).await;
            }
            self.response
                .lock()
                .expect("lock")
                .take()
                .unwrap_or_else(|| Err(ArchiveError::Transport("no scripted response".into())))
        }
    }

    /// The body the endpoint this feature was measured against really returns, trimmed to the
    /// shape: 22 ids of which two are claude's.
    const REAL_BODY: &str = r#"{"object":"list","data":[
        {"id":"claude-fable-5","object":"model"},
        {"id":"claude-opus-5","object":"model"},
        {"id":"gpt-5.6-sol","object":"model"},
        {"id":"gpt-image-2","object":"model"}
    ]}"#;

    #[test]
    fn a_bare_host_takes_v1_models_and_a_host_with_a_path_takes_models_under_it() {
        // The two shapes in the wild. `https://api.openai.com/v1` + `/v1/models` would be
        // `/v1/v1/models`, which is the bug this rule exists to avoid.
        assert_eq!(
            models_url("http://192.168.1.1:18789").expect("bare"),
            "http://192.168.1.1:18789/v1/models"
        );
        assert_eq!(
            models_url("https://api.anthropic.com").expect("bare"),
            "https://api.anthropic.com/v1/models"
        );
        assert_eq!(
            models_url("https://api.openai.com/v1").expect("path"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_url("https://gw.example/api/v3").expect("path"),
            "https://gw.example/api/v3/models"
        );
        // A trailing slash is the same endpoint, and `//models` 404s on several gateways.
        assert_eq!(
            models_url("https://api.openai.com/v1/").expect("slash"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_url("https://api.anthropic.com/").expect("slash"),
            "https://api.anthropic.com/v1/models"
        );
    }

    #[test]
    fn a_base_url_that_is_not_a_plain_http_path_is_refused_rather_than_spliced() {
        assert_eq!(models_url("").unwrap_err(), DiscoveryFailure::NoEndpoint);
        assert_eq!(models_url("   ").unwrap_err(), DiscoveryFailure::NoEndpoint);
        assert_eq!(
            models_url("api.anthropic.com").unwrap_err(),
            DiscoveryFailure::NotHttp
        );
        assert_eq!(
            models_url("file:///etc/passwd").unwrap_err(),
            DiscoveryFailure::NotHttp
        );
        assert_eq!(
            models_url("ws://gw.example").unwrap_err(),
            DiscoveryFailure::NotHttp
        );
        assert_eq!(
            models_url("https://").unwrap_err(),
            DiscoveryFailure::NotHttp
        );
        // A signed-query gateway keeps its credential in the query; there is no correct place to
        // splice a path into that, so it is refused rather than guessed at.
        assert_eq!(
            models_url("https://gw.example/v1?key=abc").unwrap_err(),
            DiscoveryFailure::NotAPath
        );
        assert_eq!(
            models_url("https://gw.example/v1#frag").unwrap_err(),
            DiscoveryFailure::NotAPath
        );
    }

    #[tokio::test]
    async fn the_ids_come_back_in_the_endpoints_own_order_with_the_url_that_was_asked() {
        let fake = Fake::answering(200, REAL_BODY);
        let found = discover(&fake, "http://192.168.1.1:18789", Some("tok"))
            .await
            .expect("discovered");
        assert_eq!(
            found.ids(),
            [
                "claude-fable-5",
                "claude-opus-5",
                "gpt-5.6-sol",
                "gpt-image-2"
            ]
        );
        assert_eq!(found.reported, 4);
        assert_eq!(found.endpoint, "http://192.168.1.1:18789/v1/models");
        // **Every family, unfiltered by vendor.** The endpoint is an aggregator fronting both
        // Anthropic- and OpenAI-family models behind one API, so dropping `gpt-*` from a claude
        // profile's answer would hide what the endpoint actually said.
        assert!(
            found.ids().iter().any(|id| id.starts_with("gpt-")),
            "{:?}",
            found.ids()
        );
    }

    /// **A display name is read where the endpoint offers one, under any of its three spellings.**
    ///
    /// The reason this matters is the machine's model advertisement rather than the profile: those
    /// rows carry a `label` a picker shows, and an endpoint-harvested list without labels is a wall
    /// of slugs beside the vendor CLI's "Sonnet 5". `display_name` is Anthropic's own,
    /// `displayName` is codex's, `name` is the OpenAI-shaped convention.
    #[tokio::test]
    async fn a_display_name_is_read_under_any_of_the_three_spellings_and_the_id_is_the_fallback() {
        let body = r#"{"data":[
            {"id":"claude-opus-5","display_name":"Claude Opus 5"},
            {"id":"gpt-5.6-sol","displayName":"Sol"},
            {"id":"glm-5.3","name":"GLM 5.3"},
            {"id":"claude-fable-5-1"},
            {"id":"bare","display_name":"   "},
            {"id":"kindonly","object":"model","owned_by":"someone"}
        ]}"#;
        let fake = Fake::answering(200, body);
        let found = discover(&fake, "https://gw.example/v1", None)
            .await
            .expect("discovered");
        let labels: Vec<Option<&str>> = found.models.iter().map(|m| m.label.as_deref()).collect();
        assert_eq!(
            labels,
            [
                Some("Claude Opus 5"),
                Some("Sol"),
                Some("GLM 5.3"),
                // No name offered, so the row is named by its id downstream rather than here.
                None,
                // Whitespace is not a name.
                None,
                // **`object` and `owned_by` are deliberately not read.** They name the *kind* of
                // thing, and a picker row called "model" is worse than one called by its id.
                None,
            ]
        );
    }

    /// An unusable *label* costs the label alone, where an unusable **id** costs the entry.
    ///
    /// The asymmetry is the point and it is `cadre_adapter::models`': a row is still selectable
    /// without a pretty name, so dropping the model over its decoration would take away a working
    /// choice. A control character in a label reaches a DOM, which is why it is dropped rather than
    /// carried.
    #[tokio::test]
    async fn a_label_no_picker_could_use_costs_the_label_and_not_the_model() {
        let body = format!(
            r#"{{"data":[
                {{"id":"claude-opus-5","display_name":"{}"}},
                {{"id":"claude-fable-5-1","display_name":"with\nnewline"}}
            ]}}"#,
            "x".repeat(MAX_ID_BYTES + 1)
        );
        let fake = Fake::answering(200, &body);
        let found = discover(&fake, "https://gw.example/v1", None)
            .await
            .expect("discovered");
        assert_eq!(
            found.ids(),
            ["claude-opus-5", "claude-fable-5-1"],
            "a model was dropped"
        );
        assert!(
            found.models.iter().all(|m| m.label.is_none()),
            "{:?}",
            found.models
        );
    }

    #[tokio::test]
    async fn the_token_crosses_as_an_authorization_bearer_header_and_never_in_the_url() {
        let fake = Fake::answering(200, REAL_BODY);
        discover(&fake, "https://gw.example/v1", Some("  sk-abc  "))
            .await
            .expect("discovered");
        let request = fake.requests().into_iter().next().expect("one request");
        assert_eq!(request.method, "GET");
        // Trimmed, so a pasted token with a trailing newline still authenticates.
        assert_eq!(
            request.headers,
            [("authorization".to_string(), "Bearer sk-abc".to_string())]
        );
        assert_eq!(request.url, "https://gw.example/v1/models");
        assert!(
            !request.url.contains("sk-abc"),
            "a credential must never be in a URL"
        );
        assert!(
            request.body.is_none(),
            "a discovery is a GET and carries no body"
        );
    }

    #[tokio::test]
    async fn a_profile_with_no_token_is_asked_unauthenticated_rather_than_not_asked() {
        // Some gateways serve their list openly, and a profile that stores only a base URL is a
        // real configuration. An endpoint that wants a credential answers 401, which is reported.
        let fake = Fake::answering(200, REAL_BODY);
        discover(&fake, "https://gw.example/v1", None)
            .await
            .expect("discovered");
        assert!(
            fake.requests()[0].headers.is_empty(),
            "no header where there is no token"
        );

        let fake = Fake::answering(200, REAL_BODY);
        discover(&fake, "https://gw.example/v1", Some("   "))
            .await
            .expect("discovered");
        assert!(
            fake.requests()[0].headers.is_empty(),
            "whitespace is not a token"
        );
    }

    #[tokio::test]
    async fn a_401_is_wrong_auth_and_names_the_header_rather_than_reporting_no_models() {
        // The distinction that matters most: an empty list here would tell somebody their endpoint
        // serves nothing, and the commonest real cause is a gateway wanting the other spelling.
        for status in [401u16, 403] {
            let fake = Fake::answering(status, "{\"error\":\"nope\"}");
            let (failure, endpoint) = discover(&fake, "https://gw.example/v1", Some("tok"))
                .await
                .unwrap_err();
            assert_eq!(failure, DiscoveryFailure::Unauthorized { status });
            let message = failure.message(&endpoint);
            assert!(message.contains("Authorization: Bearer"), "{message}");
            assert!(
                message.contains("rather than an endpoint with no models"),
                "{message}"
            );
        }
    }

    #[tokio::test]
    async fn a_401_is_not_retried_with_the_other_header_spelling() {
        // Re-sending a credential to a host that has just rejected it turns one wrong guess into
        // two exposures. One request, and only one.
        let fake = Fake::answering(401, "");
        let _ = discover(&fake, "https://gw.example/v1", Some("tok"))
            .await
            .unwrap_err();
        assert_eq!(
            fake.requests().len(),
            1,
            "a refused credential must not be sent again"
        );
    }

    #[tokio::test]
    async fn each_way_an_endpoint_can_fail_to_offer_a_list_is_its_own_answer() {
        let cases: [(u16, &str, DiscoveryFailure); 6] = [
            // `/v1/models` is a convention, not a guarantee.
            (404, "not found", DiscoveryFailure::NotFound),
            (500, "boom", DiscoveryFailure::HttpStatus { status: 500 }),
            // The classic: a reverse proxy answering 200 with an HTML holding page.
            (
                200,
                "<html><body>Gateway</body></html>",
                DiscoveryFailure::NotJson,
            ),
            // Valid JSON, wrong shape — Google's spelling, which this module deliberately does not
            // parse because it lives at another path.
            (
                200,
                r#"{"models":[{"name":"models/gemini-3.7-flash"}]}"#,
                DiscoveryFailure::Unrecognised,
            ),
            (
                200,
                r#"{"data":{"claude-fable-5":{}}}"#,
                DiscoveryFailure::Unrecognised,
            ),
            // A recognised shape naming nothing usable: the endpoint answered the question.
            (
                200,
                r#"{"data":[{"object":"model"},{"id":""}]}"#,
                DiscoveryFailure::Empty,
            ),
        ];
        for (status, body, expected) in cases {
            let fake = Fake::answering(status, body);
            let (failure, endpoint) = discover(&fake, "https://gw.example/v1", Some("tok"))
                .await
                .unwrap_err();
            assert_eq!(failure, expected, "status {status} body {body}");
            // Every one of them says which endpoint, so a machine with several profiles is legible.
            assert!(
                failure.message(&endpoint).contains("gw.example"),
                "{expected:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_unreachable_endpoint_is_told_from_one_that_answered() {
        let fake = Fake::failing();
        let (failure, endpoint) = discover(&fake, "https://gw.example/v1", Some("tok"))
            .await
            .unwrap_err();
        assert_eq!(failure, DiscoveryFailure::Unreachable);
        assert_eq!(endpoint, "https://gw.example/v1/models");
    }

    #[tokio::test(start_paused = true)]
    async fn an_endpoint_that_never_answers_times_out_rather_than_hanging_the_page() {
        let fake = Fake::hanging();
        let (failure, endpoint) = discover(&fake, "https://gw.example/v1", Some("tok"))
            .await
            .unwrap_err();
        assert_eq!(failure, DiscoveryFailure::TimedOut);
        assert!(
            failure.message(&endpoint).contains("10s"),
            "the wait is named"
        );
    }

    /// **The fence on the module's one real risk.**
    ///
    /// Every failure, with a token that is a substring of nothing else, and a transport whose own
    /// error carries a credential-bearing URL. Nothing this module produces may contain either.
    #[tokio::test(start_paused = true)]
    async fn no_failure_message_can_carry_the_token() {
        const TOKEN: &str = "sk-live-do-not-leak-me";
        #[allow(clippy::type_complexity)] // read in place; an alias would name a one-use type
        let attempts: Vec<(Box<dyn Fn() -> Fake>, &str)> = vec![
            (
                Box::new(|| Fake::answering(401, "")),
                "https://gw.example/v1",
            ),
            (
                Box::new(|| Fake::answering(404, "")),
                "https://gw.example/v1",
            ),
            (
                Box::new(|| Fake::answering(500, "the token was sk-live-do-not-leak-me")),
                "https://gw.example/v1",
            ),
            (
                Box::new(|| Fake::answering(200, "<html>sk-live-do-not-leak-me</html>")),
                "https://gw.example/v1",
            ),
            (
                Box::new(|| Fake::answering(200, "{}")),
                "https://gw.example/v1",
            ),
            (
                Box::new(|| Fake::answering(200, r#"{"data":[]}"#)),
                "https://gw.example/v1",
            ),
            (Box::new(Fake::failing), "https://gw.example/v1"),
            (Box::new(Fake::hanging), "https://gw.example/v1"),
            // And the pre-flight refusals, where the *base URL* is what gets named. A URL carrying
            // userinfo is the case `redact_endpoint` exists for.
            (Box::new(|| Fake::answering(200, REAL_BODY)), "not-a-url"),
            (
                Box::new(|| Fake::answering(200, REAL_BODY)),
                "https://user:sk-live-do-not-leak-me@gw.example/v1?k=1",
            ),
            (Box::new(|| Fake::answering(200, REAL_BODY)), ""),
        ];
        for (make, base) in attempts {
            let fake = make();
            let (failure, endpoint) = discover(&fake, base, Some(TOKEN)).await.unwrap_err();
            let message = failure.message(&endpoint);
            assert!(
                !message.contains(TOKEN),
                "{failure:?} leaked the token: {message}"
            );
            assert!(
                !endpoint.contains(TOKEN),
                "{failure:?} leaked the token in the endpoint"
            );
            // And the body of a third party's error page is not quoted either: it is somebody
            // else's text on a frame that crosses a relay and lands in a DOM.
            assert!(
                !message.contains("<html>"),
                "{failure:?} quoted a response body: {message}"
            );
        }
    }

    #[tokio::test]
    async fn a_success_never_carries_the_token_either() {
        const TOKEN: &str = "sk-live-do-not-leak-me";
        let fake = Fake::answering(200, REAL_BODY);
        let found = discover(
            &fake,
            "https://user:sk-live-do-not-leak-me@gw.example/v1",
            Some(TOKEN),
        )
        .await
        .expect("discovered");
        // `redact_endpoint` strips userinfo, so the endpoint a client is shown carries neither the
        // profile's token nor a credential that happened to be in the URL.
        assert_eq!(found.endpoint, "https://gw.example/v1/models");
        assert!(!found.ids().iter().any(|id| id.contains(TOKEN)));
    }

    #[tokio::test]
    async fn an_entry_cadre_cannot_read_costs_that_entry_and_not_the_answer() {
        // A third party's JSON, unversioned. `claude_models_from_initialize`'s rule.
        let body = format!(
            r#"{{"data":[
                {{"id":"claude-fable-5"}},
                {{"id":42}},
                {{"nope":"claude-opus-5"}},
                {{"id":"  claude-opus-5  "}},
                {{"id":"claude-fable-5"}},
                {{"id":"bad\u0007id"}},
                {{"id":"{}"}}
            ]}}"#,
            "x".repeat(MAX_ID_BYTES + 1)
        );
        let fake = Fake::answering(200, &body);
        let found = discover(&fake, "https://gw.example/v1", Some("tok"))
            .await
            .expect("discovered");
        // Trimmed, deduplicated, and the control-carrying and over-long ids dropped rather than
        // truncated -- an id is a key, so half of one is a different model.
        assert_eq!(found.ids(), ["claude-fable-5", "claude-opus-5"]);
        assert_eq!(found.reported, 2, "a repeat is not a second model");
    }

    #[tokio::test]
    async fn an_endpoint_with_more_ids_than_a_profile_can_hold_says_so_instead_of_looking_complete()
    {
        let ids: Vec<String> = (0..MAX_DISCOVERED + 7)
            .map(|i| format!(r#"{{"id":"m-{i}"}}"#))
            .collect();
        let fake = Fake::answering(200, &format!(r#"{{"data":[{}]}}"#, ids.join(",")));
        let found = discover(&fake, "https://gw.example/v1", Some("tok"))
            .await
            .expect("discovered");
        assert_eq!(
            found.models.len(),
            MAX_DISCOVERED,
            "capped to what a profile can store"
        );
        assert_eq!(
            found.reported,
            MAX_DISCOVERED + 7,
            "and the real count is still reported"
        );
    }

    /// **A ranked discovery cuts the cap by rank, not by position** (#1373): an id the ranking puts
    /// first survives the cap even when the endpoint lists it last, the endpoint's own order holds
    /// within a rank, and the count of what was named is unchanged.
    #[tokio::test]
    async fn a_ranked_discovery_keeps_the_first_ranked_ids_through_the_cap() {
        let mut ids: Vec<String> = (0..MAX_DISCOVERED + 3)
            .map(|i| format!(r#"{{"id":"m-{i}"}}"#))
            .collect();
        ids.push(r#"{"id":"wanted-b"}"#.to_string());
        ids.push(r#"{"id":"wanted-a","display_name":"Wanted A"}"#.to_string());
        let fake = Fake::answering(200, &format!(r#"{{"data":[{}]}}"#, ids.join(",")));
        let rank = |id: &str| u8::from(!id.starts_with("wanted"));
        let found = discover_ranked(&fake, "https://gw.example/v1", None, &rank)
            .await
            .expect("discovered");
        assert_eq!(found.models.len(), MAX_DISCOVERED);
        assert_eq!(found.reported, MAX_DISCOVERED + 5);
        assert_eq!(found.models[0].id, "wanted-b");
        assert_eq!(found.models[1].id, "wanted-a");
        assert_eq!(found.models[1].label.as_deref(), Some("Wanted A"));
        assert_eq!(found.models[2].id, "m-0");
        // Unranked, the same answer keeps the endpoint's first ids, as a profile's discovery does.
        let fake = Fake::answering(200, &format!(r#"{{"data":[{}]}}"#, ids.join(",")));
        let plain = discover(&fake, "https://gw.example/v1", None)
            .await
            .expect("discovered");
        assert!(plain.models.iter().all(|model| model.id.starts_with("m-")));
    }

    /// **A repeat past the cap is still one model** — the defect an independent review found.
    ///
    /// The duplicate check used to read the *capped* list, so an id repeated after the cap was
    /// reached was never found there and counted twice. On an aggregator listing a model once per
    /// upstream — the case the cap exists for — the page would then claim the endpoint served more
    /// distinct ids than it did.
    #[tokio::test]
    async fn a_repeat_past_the_cap_is_not_counted_as_a_second_model() {
        let mut entries: Vec<String> = (0..MAX_DISCOVERED + 7)
            .map(|i| format!(r#"{{"id":"m-{i}"}}"#))
            .collect();
        // Two ids repeated, both of which arrived *after* the cap was reached.
        entries.push(format!(r#"{{"id":"m-{}"}}"#, MAX_DISCOVERED + 3));
        entries.push(format!(r#"{{"id":"m-{}"}}"#, MAX_DISCOVERED + 6));
        let fake = Fake::answering(200, &format!(r#"{{"data":[{}]}}"#, entries.join(",")));
        let found = discover(&fake, "https://gw.example/v1", Some("tok"))
            .await
            .expect("discovered");
        assert_eq!(found.models.len(), MAX_DISCOVERED);
        assert_eq!(
            found.reported,
            MAX_DISCOVERED + 7,
            "the two repeats were counted again"
        );
    }
}
