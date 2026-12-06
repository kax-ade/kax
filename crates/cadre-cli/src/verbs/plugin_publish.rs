//! `cadre plugin publish` — the other end of `cadre plugin pack`.
//!
//! Spec: `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` §4.4, against the ten routes
//! of §4.3 (`services/api/internal/registry/routes.go`).
//!
//! # Two ways to authenticate
//!
//! As the signed-in account (the default): the relay's api-token, whose user must own the id's
//! publisher. Or, with `--github-oidc` in a GitHub Actions job, as the **workflow**: the OIDC token
//! GitHub mints for the run, which the registry admits when `CADRE_REGISTRY_TRUSTED_PUBLISHERS`
//! grants that repository, ref and workflow the publisher (`services/api/internal/registry/
//! trusted_publishing.go`). The second is how the official plugins' CI publishes without holding
//! anyone's account key, and it needs no account on the machine at all.
//!
//! `--registry` still defaults to [`DEV_REGISTRY_URL`], not to the client's `DEFAULT_REGISTRY_URL`:
//! a publish is the one command where an unintended target is worse than a refusal, so the
//! production registry is something a caller names.
//!
//! # The id and the version are read out of the archive, never asked for
//!
//! A publish addresses `PUT /plugins/{id}/versions/{version}`, and both values are in the archive
//! already. Asking for them on the command line would create a way to be wrong: an archive of
//! `hello-frame 1.0.0` published as `1.0.1` is a version whose manifest disagrees with its own
//! address, which the registry refuses (`publish.go`'s `manifest.id != {id}` check) one round trip
//! and one 256 MiB upload later. So the archive is opened here, unpacked through **the daemon's own
//! unpacker** and validated through the daemon's own [`validate_package`], and the manifest it
//! carries is what addresses the request.
//!
//! Using the daemon's unpacker rather than reading one tar entry is the same argument
//! `plugin_verb`'s header makes about `pack`: the registry's Go unpacker is a deliberate twin of the
//! Rust one, so a package one of them refuses must be refused by all three. In particular a
//! `tar -czf x.tgz .` archive — GNU tar writes a `./` root entry for that — is refused here, by the
//! same rule and with the same reason, instead of being uploaded and refused by the server.
//!
//! # What is checked here and what is checked there
//!
//! Locally: the archive exists, is one of the two formats, unpacks, holds a manifest, and its
//! `--platform` is one of the seven words the wire's `PluginPlatform` grammar admits. That last one
//! is the vocabulary check §4.4 asks for locally — the registry's own answer to a bad platform is a
//! `400` after the whole body has been offered, and a typo in a flag should not cost an upload.
//!
//! Remotely: whether this account (or workflow) may publish under the prefix, and whether that
//! version already exists. Neither is knowable from here, and neither is guessed.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_archive::{HttpRequest, HttpResponse, HttpTransport};
use cadred::plugins::install::MAX_ARCHIVE_BYTES;
use cadred::plugins::packages::{read_manifest, validate_package};
use cadred::plugins::unpack::{unpack_archive, ArchiveKind, MAX_UNPACKED_BYTES};

use super::spawn_verb::report_error;
use crate::cli::PluginPublishArgs;
use crate::errors::EXIT_OK;

/// Where `docker-compose.dev.yml` puts the registry. See the module header for why this, and not
/// the official URL, is the default.
pub const DEV_REGISTRY_URL: &str = "http://127.0.0.1:8792";

/// Where §4.3's routes live under a registry's base URL. The third copy of one string; see
/// `cadred::plugins::install`'s note on the other two.
const REGISTRY_ROUTE_PREFIX: &str = "/registry/v1";

/// The wire's `PluginPlatform`, spelled out.
///
/// A list rather than the regex `PluginPlatform` is, because this is also the **help text**: a
/// person who typed `win-x64` needs to be told the seven words, and a refusal that quoted a regexp
/// would be a refusal only its author can read. Pinned to the schema by
/// [`tests::the_platform_vocabulary_is_the_wires_own`].
const PLATFORMS: [&str; 7] = [
    "any",
    "win32-x64",
    "win32-arm64",
    "darwin-x64",
    "darwin-arm64",
    "linux-x64",
    "linux-arm64",
];

/// The default `--platform`: a package with no native code is installable everywhere.
const ANY_PLATFORM: &str = "any";

/// What the archive on disk turns out to be.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalArchive {
    pub plugin_id: String,
    pub version: String,
    /// Distinct contribution `kind` values declared by the manifest, sorted.
    pub contribution_kinds: Vec<String>,
    /// Distinct `permissions` declared by the manifest, sorted.
    pub permissions: Vec<String>,
    /// Lower-case hex of the sha256 of the file's bytes, printed on success so it can be compared
    /// with what the registry reports having stored.
    pub sha256: String,
    /// `application/gzip` or `application/zip`, off the **bytes** rather than off the file name:
    /// `detect` reads the magic number, and the registry does the same on its side.
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}

/// One publish's address and credential.
pub struct Publish<'a> {
    /// The registry's base URL, already normalised by [`registry_base`].
    pub registry: &'a str,
    pub archive: &'a LocalArchive,
    pub platform: &'a str,
    /// A relay bearer. **Never printed, never logged, and never sent anywhere but `registry`** —
    /// see [`publish_archive`].
    pub token: &'a str,
}

/// What the registry reported storing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Published {
    /// The download URL, absolute: the registry answers a root-relative route (it does not know the
    /// origin it is reached at — `catalog.go`'s `RoutePrefix` comment) and this joins it back on.
    pub url: String,
    pub sha256: String,
}

// ---------------------------------------------------------------------------------------------
// Reading the archive
// ---------------------------------------------------------------------------------------------

/// Read `path` and work out what package it holds.
///
/// # The cap is the **registry's** publish limit, not the unpacked one
///
/// [`MAX_ARCHIVE_BYTES`] (256 MiB, spec §4.3) and not `MAX_UNPACKED_BYTES` (512 MiB): the number
/// that has to agree is the one the server will refuse a body over, and an archive between the two
/// would be accepted here, cost an account resolution, a minted bearer and a 300 MiB upload, and
/// then come back `413`. Checked on the metadata *and* on the bytes read, which is the discipline
/// `install.rs`'s own `read_local` states: a file can be appended to between the two, so the cap
/// that holds is the one on what was actually read. Both matter for a second reason an independent
/// review pass raised -- without the metadata check, `fs::read` would buffer the whole file before
/// anything could object to its size.
///
/// # Errors
///
/// The file could not be read, is over the cap, is neither format, does not unpack, or is not a
/// package the daemon would install — whatever [`read_manifest`] or [`validate_package`] refused, so
/// the sentence is the one the person would have got from `cadre plugin install`.
pub fn read_archive(path: &Path) -> Result<LocalArchive, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|err| format!("{} could not be read: {err}", path.display()))?;
    if metadata.len() > MAX_ARCHIVE_BYTES {
        return Err(over_cap(path));
    }
    let bytes = std::fs::read(path)
        .map_err(|err| format!("{} could not be read: {err}", path.display()))?;
    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err(over_cap(path));
    }
    let kind = ArchiveKind::detect(path, &bytes)
        .ok_or_else(|| format!("{} is neither a .tar.gz nor a .zip", path.display()))?;
    let staging = Staging::new()?;
    // The daemon's unpacker, with its refusals: a traversal, an absolute entry, a link, a `./`
    // root entry, and anything over the cap. See the module header for why this and not a single
    // tar entry read.
    unpack_archive(&bytes, kind, &staging.0, MAX_UNPACKED_BYTES)
        .map_err(|reason| format!("{}: {reason}", path.display()))?;
    let manifest_path = staging.0.join("manifest.json");
    let manifest =
        read_manifest(&manifest_path).map_err(|reason| format!("{}: {reason}", path.display()))?;
    validate_package(&staging.0, &manifest)
        .map_err(|reason| format!("{}: {reason}", path.display()))?;
    let (contribution_kinds, permissions) = manifest_requirements(&manifest_path)
        .map_err(|reason| format!("{}: {reason}", path.display()))?;
    Ok(LocalArchive {
        plugin_id: manifest.id,
        version: manifest.version,
        contribution_kinds,
        permissions,
        sha256: sha256_hex(&bytes),
        content_type: match kind {
            ArchiveKind::TarGz => "application/gzip",
            ArchiveKind::Zip => "application/zip",
        },
        bytes,
    })
}

/// Distinct, sorted contribution kinds and permissions declared by a validated `manifest.json`.
///
/// Read from JSON rather than matching on Rust enum variants so a newly added kind or permission is
/// checked automatically against `GET /registry/v1/schema` without a second table here (#1103).
fn manifest_requirements(manifest_path: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let raw = std::fs::read(manifest_path)
        .map_err(|err| format!("manifest.json could not be read: {err}"))?;
    let value: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|err| format!("manifest.json could not be parsed: {err}"))?;
    let mut kinds = std::collections::BTreeSet::new();
    if let Some(items) = value.get("contributions").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(kind) = item.get("kind").and_then(|v| v.as_str()) {
                kinds.insert(kind.to_string());
            }
        }
    }
    let mut permissions = std::collections::BTreeSet::new();
    if let Some(items) = value.get("permissions").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(perm) = item.as_str() {
                permissions.insert(perm.to_string());
            }
        }
    }
    Ok((
        kinds.into_iter().collect(),
        permissions.into_iter().collect(),
    ))
}

fn over_cap(path: &Path) -> String {
    format!(
        "{} is larger than the {MAX_ARCHIVE_BYTES} bytes a plugin package may be",
        path.display()
    )
}

/// The directory the archive is unpacked into, removed when this goes out of scope.
///
/// A guard rather than a cleanup at each `return`, for the reason the installer's own `Staging` has:
/// this function has half a dozen ways to fail and none of them may leave a tree behind.
struct Staging(PathBuf);

/// Tells one staging directory from another within this process. See [`Staging`].
static NEXT_STAGING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

impl Staging {
    fn new() -> Result<Self, String> {
        Self::named(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|since| since.as_nanos())
                .unwrap_or_default(),
        )
    }

    /// The naming, with the clock passed in so that [`tests`] can pin it.
    ///
    /// Split out from [`Staging::new`] for one reason: the bug this guards against is "two names
    /// agreed", and the only honest way to test that is to *give* two calls the same clock reading
    /// rather than to hope two threads manage it. A barrier synchronises the threads but not the
    /// clock read, so a threaded test proves what it means to prove only on a machine whose clock
    /// is coarse (macOS's ticks at 1000 ns; Linux's is often finer), which would make it pass on
    /// the very code it exists to catch.
    fn named(nanos: u128) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "cadre-plugin-publish-{}-{}-{}",
            std::process::id(),
            nanos,
            // Two `read_archive` calls in one process are concurrent, and the clock above cannot
            // tell them apart: it ticks once per **1000 ns** here while being asked for
            // nanoseconds, so sixteen readers arriving together shared a directory in 99.2% of
            // rounds. Whichever finished first then removed the tree the others were still reading,
            // and they reported a file "missing from the package". A counter, because a clock is
            // not an identity -- the same reasoning, and the same shape, as `plugins::install`'s
            // `NEXT_STAGING`.
            NEXT_STAGING.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir)
            .map_err(|err| format!("a scratch directory could not be created: {err}"))?;
        Ok(Self(dir))
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

// ---------------------------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------------------------

/// `https://host[:port][/prefix]` with trailing slashes removed, or why this is not a registry URL.
///
/// The same rule the client's `normalizeBase` and the daemon's `registry_base` apply, and it is
/// load-bearing here for one more reason than there: **this request carries a bearer token**, so a
/// base this function admitted is a host the caller's relay credential is handed to. A scheme that
/// is not `http(s)` is refused rather than passed to a transport that would refuse it later with a
/// sentence about relay URLs.
///
/// Two things an independent review pass added, and both are about refusing *here* rather than
/// three steps later:
///
/// - **The authority is parsed, not merely scanned.** `http://h:not-a-port` used to reach
///   `HttpTransport::send`, which refuses it — after an account has been resolved and a bearer
///   minted against the relay. A malformed URL is decidable from the string.
/// - **`user:password@` is refused.** The transport never strips userinfo (`parse` hands the whole
///   authority to `TcpStream::connect`), so it has never worked; and a base is interpolated into
///   every refusal below, which is not where a password should end up.
pub fn registry_base(registry: &str) -> Result<String, String> {
    let refused = || format!("{registry:?} is not an http(s) registry URL");
    let trimmed = registry.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .ok_or_else(refused)?;
    let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if host_end == 0
        || trimmed.contains(['?', '#'])
        || trimmed.chars().any(char::is_whitespace)
        || trimmed.contains("..")
    {
        return Err(refused());
    }
    let authority = &rest[..host_end];
    // Its own sentence, and one that does **not** echo the URL: this is the branch where the URL
    // holds a password, and a message about a credential must not be where the credential ends up.
    if authority.contains('@') {
        return Err(
            "a registry URL must not carry a `user:password@` — the credential would reach a \
             refusal and an error log, and this transport does not send one anyway"
                .to_string(),
        );
    }
    if !valid_authority(authority) {
        return Err(refused());
    }
    Ok(trimmed.to_string())
}

/// `host`, `host:port` or `[v6]` / `[v6]:port` — with **no userinfo** and a port that is a port.
///
/// Deliberately narrow rather than a URL parser: the only thing downstream of this is
/// `TcpStream::connect`, which takes exactly these shapes and fails on anything else.
fn valid_authority(authority: &str) -> bool {
    // Userinfo: see [`registry_base`].
    if authority.contains('@') {
        return false;
    }
    // A port, when there is one, must be a port. `Option` rather than `&str` so a bare trailing
    // colon (`h:`) is told from no port at all -- the transport hands `h:` straight to
    // `TcpStream::connect`, which fails on it.
    let (host, port): (&str, Option<&str>) = if let Some(rest) = authority.strip_prefix('[') {
        // An IPv6 literal is bracketed and full of colons, so the port is what follows the bracket.
        match rest.split_once(']') {
            Some((inside, after)) if !inside.is_empty() => (
                inside,
                match after {
                    "" => None,
                    _ => Some(after.strip_prefix(':').unwrap_or("not a port")),
                },
            ),
            _ => return false,
        }
    } else if authority.contains(']') {
        return false;
    } else {
        match authority.split_once(':') {
            // A second colon with no brackets is an unbracketed IPv6 literal, which is not an
            // authority whatever it looks like.
            Some((_, port)) if port.contains(':') => return false,
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        }
    };
    if host.is_empty() {
        return false;
    }
    match port {
        Some(port) => port.parse::<u16>().is_ok_and(|number| number > 0),
        None => true,
    }
}

/// One of the seven words the wire admits, or a refusal naming all of them.
///
/// # Errors
///
/// The platform is not in the vocabulary.
pub fn platform_word(platform: &str) -> Result<&str, String> {
    if PLATFORMS.contains(&platform) {
        return Ok(platform);
    }
    Err(format!(
        "{platform:?} is not a platform a plugin package can be published for; \
         use one of: {}",
        PLATFORMS.join(", ")
    ))
}

/// Check `GET {registry}/registry/v1/schema` before authenticating or uploading (#1103).
///
/// If the target registry advertises its accepted contribution kinds and permissions, refuse early
/// when this archive requires one the deployed registry does not yet know — instead of minting a
/// token, uploading up to 256 MiB, and failing with a generic 422. An older registry that answers
/// 404/405 (or any non-200 / unreachable response) is allowed through so the publish path remains
/// backward-compatible and reports transport/auth errors the usual way.
pub async fn check_registry_schema(
    http: &dyn HttpTransport,
    registry: &str,
    archive: &LocalArchive,
) -> Result<(), String> {
    if archive.contribution_kinds.is_empty() && archive.permissions.is_empty() {
        return Ok(());
    }
    let url = format!("{registry}{REGISTRY_ROUTE_PREFIX}/schema");
    let Ok(response) = http
        .send(HttpRequest {
            method: "GET",
            url,
            headers: vec![("accept".to_string(), "application/json".to_string())],
            body: None,
        })
        .await
    else {
        return Ok(());
    };
    if response.status != 200 {
        return Ok(());
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SchemaCapabilities {
        #[serde(default)]
        contribution_kinds: Vec<String>,
        #[serde(default)]
        permissions: Vec<String>,
    }
    let Ok(caps) = serde_json::from_slice::<SchemaCapabilities>(&response.body) else {
        return Ok(());
    };
    let mut problems = Vec::new();
    if !caps.contribution_kinds.is_empty() {
        let missing: Vec<&str> = archive
            .contribution_kinds
            .iter()
            .filter(|kind| !caps.contribution_kinds.iter().any(|k| k == *kind))
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            problems.push(format!(
                "unsupported contribution kind(s): {}",
                missing.join(", ")
            ));
        }
    }
    if !caps.permissions.is_empty() {
        let missing: Vec<&str> = archive
            .permissions
            .iter()
            .filter(|perm| !caps.permissions.iter().any(|p| p == *perm))
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            problems.push(format!("unsupported permission(s): {}", missing.join(", ")));
        }
    }
    if problems.is_empty() {
        return Ok(());
    }
    Err(format!(
        "{registry} does not yet accept the manifest schema {} {} requires ({}); \
         redeploy cadre-registry before publishing",
        archive.plugin_id,
        archive.version,
        problems.join("; ")
    ))
}

/// `PUT {registry}/registry/v1/plugins/{id}/versions/{version}?platform={platform}`.
///
/// # What reaches the terminal, and what does not
///
/// The token is a header and nothing else: it is not in the URL (a URL reaches a proxy log and this
/// process's own error strings), and no refusal below repeats it. The registry's own message *is*
/// repeated for the statuses where it is the publisher's archive described back to them (`422`), and
/// truncated, because a body is a remote server's choice of what this terminal prints.
///
/// **And every message is swept for the token before it leaves.** An independent review pass
/// pointed out that a registry answering `{"error":"Bearer <the token you sent>"}` would have this
/// function print the credential back out — which is a bug even though the caller already holds it,
/// because a `cadre plugin publish` failure is a line somebody pastes into an issue or a CI log.
/// One sweep at the exit rather than a rule per branch: a later branch that forgets is the whole
/// failure mode.
///
/// # Errors
///
/// One sentence for a person. A `409` and a `401` have their own, because both have an obvious next
/// step and neither is a defect; everything else names the status.
pub async fn publish_archive(
    http: &dyn HttpTransport,
    request: &Publish<'_>,
) -> Result<Published, String> {
    let url = format!(
        "{}{REGISTRY_ROUTE_PREFIX}/plugins/{}/versions/{}?platform={}",
        request.registry, request.archive.plugin_id, request.archive.version, request.platform
    );
    let response = http
        .send(HttpRequest {
            method: "PUT",
            url: url.clone(),
            headers: vec![
                (
                    "authorization".to_string(),
                    format!("Bearer {}", request.token),
                ),
                (
                    "content-type".to_string(),
                    request.archive.content_type.to_string(),
                ),
            ],
            body: Some(request.archive.bytes.clone()),
        })
        .await
        .map_err(|err| {
            format!(
                "{} could not be published: {err}",
                request.archive.plugin_id
            )
        })?;
    let response = with_body_redacted(response, request.token);
    answered(request, &response).map_err(|message| without_token(message, request.token))
}

/// The response with every occurrence of `token` in its body replaced, **before** anything reads
/// the body. [`detail`] cuts a body at 200 characters, and a token echoed across that cut would
/// leave a prefix [`without_token`] can no longer recognise -- so the sweep has to happen while the
/// token is still whole. `without_token` still runs on the finished message as well.
fn with_body_redacted(response: HttpResponse, token: &str) -> HttpResponse {
    if token.len() < MIN_REDACTABLE_TOKEN {
        return response;
    }
    let text = String::from_utf8_lossy(&response.body);
    if !text.contains(token) {
        return response;
    }
    HttpResponse {
        status: response.status,
        body: text.replace(token, "<redacted>").into_bytes(),
    }
}

/// The status, as a sentence. Split from [`publish_archive`] so that **one** exit sweeps the token
/// out of whatever any branch composed; see that function's doc comment.
fn answered(request: &Publish<'_>, response: &HttpResponse) -> Result<Published, String> {
    match response.status {
        200 | 201 => decode_published(request, response),
        401 => Err(format!(
            "{} did not accept this sign-in. Run `cadre login <relay-url>` and try again.",
            request.registry
        )),
        // §4.3's byte-identical refusal: "no such plugin" and "not yours" are one answer, on
        // purpose, so this sentence has to name both possibilities rather than pick one.
        404 => Err(format!(
            "{} will not publish {}: either the `{}` publisher prefix is not yours, or it has not \
             been claimed yet.",
            request.registry,
            request.archive.plugin_id,
            publisher_of(&request.archive.plugin_id)
        )),
        409 => Err(format!(
            "{} {} is already published; publish a new version.",
            request.archive.plugin_id, request.archive.version
        )),
        413 => Err(format!(
            "{} is larger than this registry accepts.",
            request.archive.plugin_id
        )),
        // The registry's own description of the archive -- a manifest field path, a file the
        // manifest names and the archive lacks. Worth repeating; truncated all the same.
        422 => Err(format!(
            "{} refused this archive: {}",
            request.registry,
            detail(response)
        )),
        429 => Err(format!(
            "{} is rate-limiting this address; try again shortly.",
            request.registry
        )),
        status => Err(format!(
            "{} answered HTTP {status}: {}",
            request.registry,
            detail(response)
        )),
    }
}

/// The shortest string [`without_token`] will treat as a credential.
///
/// A relay bearer is a JWT — three base64 segments, several hundred characters — so this is far
/// below any real one and far above the lengths that would make the sweep destructive. Without a
/// floor, a one-character "token" (a test's, or a misconfiguration's) matches most words in the
/// sentence and the redaction eats the message rather than the secret. That is not hypothetical:
/// it is what the first version of this did to a test whose token was `"t"`.
const MIN_REDACTABLE_TOKEN: usize = 16;

/// The same message with the bearer removed, wherever a remote body managed to put it.
///
/// A whole-string replace rather than a check-and-refuse: the point is that the sentence still
/// reaches the person, minus the credential. Below [`MIN_REDACTABLE_TOKEN`] the message is left
/// alone — see that constant.
fn without_token(message: String, token: &str) -> String {
    if token.len() < MIN_REDACTABLE_TOKEN || !message.contains(token) {
        return message;
    }
    message.replace(token, "<redacted>")
}

/// The publisher prefix of a namespaced id, or the whole id when it has none.
fn publisher_of(plugin_id: &str) -> &str {
    plugin_id
        .split_once('.')
        .map_or(plugin_id, |(publisher, _)| publisher)
}

/// `PublishedResponse` (`catalog.go`), narrowly: the download URL and the digest.
///
/// # Nothing here is printed on the registry's word
///
/// Both fields end up on a terminal, and an independent review pass found both to be a hole when
/// they were copied out of the body verbatim.
///
/// - **The digest is compared, not reported.** `Publish` hashes the bytes it received, so a digest
///   that differs from the one this process computed over the bytes it *sent* means the two are not
///   the same bytes — a truncated upload, or a registry answering about something else. A publisher
///   has to know that, so it is a refusal rather than a printed surprise, and what is printed on
///   success is the local digest, which is the one that describes the archive on disk.
/// - **The URL is held to the route it is supposed to be.** A root-relative path under
///   [`REGISTRY_ROUTE_PREFIX`], with no control characters and no room for an ANSI escape sequence:
///   a `\r` in a printed line rewrites it, and a megabyte of it fills a scrollback. A body that
///   does not fit falls back to the route this process can compose itself out of values it already
///   holds, so the URL printed is always one that addresses what was published.
fn decode_published(request: &Publish<'_>, response: &HttpResponse) -> Result<Published, String> {
    #[derive(serde::Deserialize)]
    struct Body {
        #[serde(default)]
        url: String,
        #[serde(default)]
        sha256: String,
    }
    let body: Body = serde_json::from_slice(&response.body).map_err(|err| {
        format!(
            "{} answered something this CLI cannot read: {err}",
            request.registry
        )
    })?;
    if !body.sha256.eq_ignore_ascii_case(&request.archive.sha256) {
        return Err(format!(
            "{} stored {} {} under a different sha256 than the archive that was sent; \
             check the upload and publish again",
            request.registry, request.archive.plugin_id, request.archive.version
        ));
    }
    let composed = format!(
        "{}{REGISTRY_ROUTE_PREFIX}/plugins/{}/versions/{}/download?platform={}",
        request.registry, request.archive.plugin_id, request.archive.version, request.platform
    );
    let usable = body.url.len() <= 512
        && body.url.starts_with(&format!("{REGISTRY_ROUTE_PREFIX}/"))
        && !body
            .url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace());
    let url = if usable {
        format!("{}{}", request.registry, body.url)
    } else {
        composed
    };
    // The local digest, deliberately: it is the one that describes the bytes on disk, and the
    // comparison above has already established that the registry agrees with it.
    Ok(Published {
        url,
        sha256: request.archive.sha256.clone(),
    })
}

/// A remote body on its way into a message a person reads: trimmed, unwrapped from `{"error":...}`
/// when it is one, and clipped to 200 characters.
///
/// The clip is on `char_indices` so a multi-byte character cannot be cut in half, and it exists
/// because a body is a remote server's choice of what this terminal prints.
fn detail(response: &HttpResponse) -> String {
    #[derive(serde::Deserialize)]
    struct Refusal {
        error: String,
    }
    let text = match serde_json::from_slice::<Refusal>(&response.body) {
        Ok(refusal) => refusal.error,
        Err(_) => String::from_utf8_lossy(&response.body).into_owned(),
    };
    let text = text.trim();
    match text.char_indices().nth(200) {
        Some((at, _)) => format!("{}...", &text[..at]),
        None => text.to_string(),
    }
}

// ---------------------------------------------------------------------------------------------
// The verb
// ---------------------------------------------------------------------------------------------

pub async fn run_publish(args: &PluginPublishArgs) -> u8 {
    let registry = match registry_base(args.registry.as_deref().unwrap_or(DEV_REGISTRY_URL)) {
        Ok(base) => base,
        Err(message) => return report_error(&message),
    };
    let platform = match platform_word(args.platform.as_deref().unwrap_or(ANY_PLATFORM)) {
        Ok(platform) => platform.to_string(),
        Err(message) => return report_error(&message),
    };
    // Before the account is resolved and before anything is signed: a broken archive is the
    // publisher's own to fix, and there is no reason to mint a token for it.
    let archive = match read_archive(&args.archive) {
        Ok(archive) => archive,
        Err(message) => return report_error(&message),
    };

    let transport = cadred::http::DaemonHttpTransport::default();
    let http: Arc<dyn HttpTransport> = Arc::new(if args.github_oidc {
        transport.with_https_connect_proxy()
    } else {
        transport
    });
    if let Err(message) = check_registry_schema(http.as_ref(), &registry, &archive).await {
        return report_error(&message);
    }
    let token = if args.github_oidc {
        let audience = args
            .oidc_audience
            .as_deref()
            .unwrap_or(DEFAULT_OIDC_AUDIENCE);
        match github_oidc_token(http.as_ref(), &|name| std::env::var(name).ok(), audience).await {
            Ok(token) => token,
            Err(message) => return report_error(&message),
        }
    } else {
        match account_token(http.clone(), args.relay_url.as_deref()).await {
            Ok(token) => token,
            Err(code) => return code,
        }
    };

    let published = publish_archive(
        http.as_ref(),
        &Publish {
            registry: &registry,
            archive: &archive,
            platform: &platform,
            token: &token,
        },
    )
    .await;
    match published {
        Ok(published) => {
            println!(
                "published {} {} ({platform})",
                archive.plugin_id, archive.version
            );
            println!("url    {}", published.url);
            println!("sha256 {}", published.sha256);
            EXIT_OK
        }
        Err(message) => report_error(&message),
    }
}

/// The signed-in account's api-token, or the exit code of a refusal already printed.
async fn account_token(
    http: Arc<dyn HttpTransport>,
    relay_url: Option<&str>,
) -> Result<String, u8> {
    let config_dir = cadred::paths::default_config_dir();
    // No `migrate_user_config` call of its own: `resolve_account` runs the legacy migration itself,
    // and calling it here would run it twice per invocation -- the duplication `ps_verb`'s own
    // comment records. Raised by an independent review pass as "a refusal that changed
    // configuration"; the migration is idempotent and is what makes a legacy `user.json` visible to
    // `resolve_account` at all, so the answer is to have one caller rather than to reorder it.
    let user = match cadred::paths::resolve_account(&config_dir, relay_url) {
        Ok(account) => account,
        Err(cadred::paths::AccountRefusal::NotSignedIn) => {
            eprintln!("{}", super::NOT_LOGGED_IN);
            return Err(1);
        }
        Err(refusal) => {
            eprintln!("{refusal}");
            return Err(1);
        }
    };
    let relay_url = relay_url.map_or_else(|| user.relay_url.clone(), str::to_string);
    // The **relay** audience: the registry verifies the same api-token the relay issues (§4.1), so
    // there is no second credential to obtain and no second key to keep.
    cadre_forwarder::rest::RelayRest::new(
        relay_url.strip_suffix('/').unwrap_or(&relay_url),
        user.user_id.clone(),
        user.public_key.clone(),
        user.secret_key.clone(),
        http,
    )
    .authenticate()
    .await
    .map_err(|err| report_error(&format!("could not authenticate to {relay_url}: {err}")))
}

// ---------------------------------------------------------------------------------------------
// --github-oidc
// ---------------------------------------------------------------------------------------------

/// What `--github-oidc` requests by default: the registry's `DefaultOIDCAudience`.
pub const DEFAULT_OIDC_AUDIENCE: &str = "cadre-registry";

/// The two variables a GitHub Actions job granted `id-token: write` carries.
const OIDC_REQUEST_URL: &str = "ACTIONS_ID_TOKEN_REQUEST_URL";
const OIDC_REQUEST_TOKEN: &str = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

/// Ask GitHub for this run's OIDC token, minted for `audience`.
///
/// `env` is a seam so a test never touches the process environment. The request token is a
/// credential of its own -- it mints tokens for any audience until the job ends -- so it is sent as
/// a header only and swept out of every message, the rule [`publish_archive`] applies to the
/// registry token.
pub async fn github_oidc_token(
    http: &dyn HttpTransport,
    env: &dyn Fn(&str) -> Option<String>,
    audience: &str,
) -> Result<String, String> {
    let (Some(url), Some(request_token)) = (
        env(OIDC_REQUEST_URL).filter(|v| !v.is_empty()),
        env(OIDC_REQUEST_TOKEN).filter(|v| !v.is_empty()),
    ) else {
        return Err(format!(
            "--github-oidc works only inside a GitHub Actions job granted \
             `permissions: id-token: write` ({OIDC_REQUEST_URL} and {OIDC_REQUEST_TOKEN} are not set)"
        ));
    };
    if audience.is_empty() || audience.chars().any(char::is_control) {
        return Err("--oidc-audience must be a non-empty string".to_string());
    }
    let separator = if url.contains('?') { '&' } else { '?' };
    let url = format!("{url}{separator}audience={}", percent_encode(audience));
    let response = http
        .send(HttpRequest {
            method: "GET",
            url,
            headers: vec![
                (
                    "authorization".to_string(),
                    format!("bearer {request_token}"),
                ),
                ("accept".to_string(), "application/json".to_string()),
            ],
            body: None,
        })
        .await
        .map_err(|err| {
            without_token(
                format!("could not reach GitHub's OIDC token endpoint: {err}"),
                &request_token,
            )
        })?;
    let response = with_body_redacted(response, &request_token);
    if response.status != 200 {
        return Err(without_token(
            format!(
                "GitHub's OIDC token endpoint answered {}: {}",
                response.status,
                detail(&response)
            ),
            &request_token,
        ));
    }
    serde_json::from_slice::<serde_json::Value>(&response.body)
        .ok()
        .and_then(|body| {
            body.get("value")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "GitHub's OIDC token endpoint answered without a token".to_string())
}

/// RFC 3986 unreserved characters pass; everything else is `%XX`.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::Mutex;

    use async_trait::async_trait;

    /// The daemon's own fixture package, which `plugin_verb`'s tests pack.
    fn fixture_package() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../cadred/tests/fixtures/plugin-packages/hello-frame")
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-cli-publish-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// The fixture, packed by the verb that packs it -- so these tests publish what `pack` really
    /// writes rather than an archive built a second way in this file.
    fn packed(into: &Path) -> PathBuf {
        let out = into.join("hello-frame-1.0.0.tgz");
        super::super::plugin_verb::pack_package(&fixture_package(), Some(&out)).expect("packs");
        out
    }

    /// One canned reply, and every request recorded whole -- headers included, because two of the
    /// properties here are about a header.
    struct Canned {
        status: u16,
        body: Vec<u8>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Canned {
        fn new(status: u16, body: &str) -> Arc<Self> {
            Arc::new(Self {
                status,
                body: body.as_bytes().to_vec(),
                seen: Mutex::new(Vec::new()),
            })
        }

        fn only(&self) -> HttpRequest {
            let seen = self.seen.lock().expect("seen");
            assert_eq!(seen.len(), 1, "exactly one request");
            seen[0].clone()
        }
    }

    #[async_trait]
    impl HttpTransport for Canned {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
            self.seen.lock().expect("seen").push(request);
            Ok(HttpResponse {
                status: self.status,
                body: self.body.clone(),
            })
        }
    }

    fn header(request: &HttpRequest, name: &str) -> Option<String> {
        request
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    }

    /// The happy path: the address is built from the **archive's** id and version, the archive's
    /// bytes are the body, the token is a header, and what is printed is the registry's answer.
    #[tokio::test]
    async fn a_publish_addresses_the_archives_own_id_and_version_and_carries_the_token_as_a_header()
    {
        let scratch = temp("happy");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        let http = Canned::new(
            201,
            &format!(
                r#"{{"id":"hello-frame","version":"1.0.0","platform":"any","sha256":"{}","sizeBytes":1,
                "url":"/registry/v1/plugins/hello-frame/versions/1.0.0/download?platform=any",
                "publishedAt":"2026-09-08T00:00:00Z"}}"#,
                archive.sha256
            ),
        );

        let published = publish_archive(
            http.as_ref(),
            &Publish {
                registry: "http://127.0.0.1:8792",
                archive: &archive,
                platform: "any",
                token: "tok-secret",
            },
        )
        .await
        .expect("published");

        let request = http.only();
        assert_eq!(request.method, "PUT");
        assert_eq!(
            request.url,
            "http://127.0.0.1:8792/registry/v1/plugins/hello-frame/versions/1.0.0?platform=any",
            "the id and version come from the manifest, and the platform is a query parameter"
        );
        assert_eq!(
            header(&request, "authorization").as_deref(),
            Some("Bearer tok-secret")
        );
        assert_eq!(
            header(&request, "content-type").as_deref(),
            Some("application/gzip")
        );
        assert_eq!(
            request.body.as_deref(),
            Some(archive.bytes.as_slice()),
            "the archive is the body"
        );
        // The token is a header and only a header: a URL reaches a proxy log.
        assert!(!request.url.contains("tok-secret"), "{}", request.url);
        assert_eq!(
            published.url,
            "http://127.0.0.1:8792/registry/v1/plugins/hello-frame/versions/1.0.0/download?platform=any",
            "the root-relative answer is joined back onto the base"
        );
        assert_eq!(
            published.sha256, archive.sha256,
            "the digest printed is the archive's own"
        );
    }

    /// The id and the version are the **archive's**, read out of its manifest rather than asked
    /// for. Repacked at another version, the address moves with it.
    #[tokio::test]
    async fn the_address_follows_the_manifest_when_the_archive_is_repacked() {
        let scratch = temp("version");
        let package = scratch.join("pkg");
        for name in ["manifest.json", "icon.svg"] {
            std::fs::create_dir_all(&package).expect("mkdir");
            std::fs::copy(fixture_package().join(name), package.join(name)).expect("copy");
        }
        std::fs::create_dir_all(package.join("frame")).expect("mkdir");
        std::fs::copy(
            fixture_package()
                .join("frame")
                .join("hello-frame.editor.html"),
            package.join("frame").join("hello-frame.editor.html"),
        )
        .expect("copy");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(package.join("manifest.json")).expect("read"))
                .expect("json");
        manifest["version"] = serde_json::json!("2.3.4");
        std::fs::write(package.join("manifest.json"), manifest.to_string()).expect("write");
        let out = scratch.join("repacked.tgz");
        super::super::plugin_verb::pack_package(&package, Some(&out)).expect("packs");

        let archive = read_archive(&out).expect("reads");

        assert_eq!(
            (archive.plugin_id.as_str(), archive.version.as_str()),
            ("hello-frame", "2.3.4")
        );
        let http = Canned::new(
            201,
            &format!(
                r#"{{"url":"/registry/v1/x","sha256":"{}"}}"#,
                archive.sha256
            ),
        );
        publish_archive(
            http.as_ref(),
            &Publish {
                registry: "http://r.test",
                archive: &archive,
                platform: "linux-x64",
                token: "t",
            },
        )
        .await
        .expect("published");
        assert_eq!(
            http.only().url,
            "http://r.test/registry/v1/plugins/hello-frame/versions/2.3.4?platform=linux-x64"
        );
    }

    /// A `409` is the immutability rule, and it has a next step: publish a new version. Non-zero
    /// exit, so a release script stops.
    #[tokio::test]
    async fn a_409_says_that_version_is_already_published_and_exits_non_zero() {
        let scratch = temp("conflict");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        let http = Canned::new(409, r#"{"error":"that version already has an archive"}"#);

        let refused = publish_archive(
            http.as_ref(),
            &Publish {
                registry: "http://r.test",
                archive: &archive,
                platform: "any",
                token: "t",
            },
        )
        .await
        .expect_err("409");

        assert!(refused.contains("already published"), "{refused}");
        assert!(refused.contains("publish a new version"), "{refused}");
        assert!(
            refused.contains("hello-frame") && refused.contains("1.0.0"),
            "{refused}"
        );
        assert_ne!(report_error(&refused), EXIT_OK, "a refusal exits non-zero");
    }

    /// A `401` is a sign-in, not a defect, so the sentence is the command that fixes it.
    #[tokio::test]
    async fn a_401_prints_the_sign_in_hint() {
        let scratch = temp("unauthorized");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        let http = Canned::new(401, r#"{"error":"unauthorized"}"#);

        let refused = publish_archive(
            http.as_ref(),
            &Publish {
                registry: "http://r.test",
                archive: &archive,
                platform: "any",
                token: "t",
            },
        )
        .await
        .expect_err("401");

        assert!(refused.contains("cadre login"), "{refused}");
    }

    /// The three refusals whose *body* is worth repeating, and the one whose body must not be
    /// trusted to be short. A `404` is §4.3's byte-identical refusal, so the sentence names both
    /// things it can mean rather than picking one.
    #[tokio::test]
    async fn the_remaining_statuses_each_say_something_actionable_and_never_echo_the_token() {
        let scratch = temp("statuses");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        let long = "x".repeat(500);
        let cases: Vec<(u16, String, &str)> = vec![
            (
                404,
                r#"{"error":"not found"}"#.to_string(),
                "publisher prefix",
            ),
            (
                422,
                r#"{"error":"manifest: /id: does not match"}"#.to_string(),
                "/id: does not match",
            ),
            (413, r#"{"error":"too large"}"#.to_string(), "larger than"),
            (
                429,
                r#"{"error":"too many writes"}"#.to_string(),
                "rate-limiting",
            ),
            (500, format!("{{\"error\":\"{long}\"}}"), "HTTP 500"),
        ];
        for (status, body, names) in cases {
            let http = Canned::new(status, &body);
            let refused = publish_archive(
                http.as_ref(),
                &Publish {
                    registry: "http://r.test",
                    archive: &archive,
                    platform: "any",
                    token: "tok-secret",
                },
            )
            .await
            .expect_err("refused");
            assert!(refused.contains(names), "{status}: {refused}");
            assert!(
                !refused.contains("tok-secret"),
                "{status}: the token reached a message: {refused}"
            );
            assert!(
                refused.len() < 400,
                "{status}: a remote body is clipped: {}",
                refused.len()
            );
        }
    }

    /// **A registry that echoes the bearer back does not get it printed.** Found by an independent
    /// review pass: a `cadre plugin publish` failure is a line somebody pastes into an issue.
    #[tokio::test]
    async fn a_body_carrying_the_bearer_back_is_swept_before_the_message_leaves() {
        let scratch = temp("reflected-token");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        let token = "tok-secret-abcdef";
        let http = Canned::new(
            422,
            &format!(r#"{{"error":"Bearer {token} was not accepted"}}"#),
        );

        let refused = publish_archive(
            http.as_ref(),
            &Publish {
                registry: "http://r.test",
                archive: &archive,
                platform: "any",
                token,
            },
        )
        .await
        .expect_err("422");

        assert!(
            !refused.contains(token),
            "the token reached the message: {refused}"
        );
        assert!(
            refused.contains("<redacted>"),
            "and the sentence still reads: {refused}"
        );
        assert!(refused.contains("was not accepted"), "{refused}");
        assert!(
            token.len() >= MIN_REDACTABLE_TOKEN,
            "the case has to use a credential-shaped token"
        );

        // And the sweep has a floor: a one-character "token" matches most words in a sentence, so
        // redacting it would eat the message rather than a secret. See MIN_REDACTABLE_TOKEN.
        assert_eq!(
            without_token("the target is not there".to_string(), "t"),
            "the target is not there"
        );
    }

    /// **Neither printed field is taken on the registry's word.**
    ///
    /// A digest that disagrees with the archive's own means the bytes stored are not the bytes sent,
    /// which is a refusal rather than a printed surprise. And a `url` carrying a `\r` -- which
    /// rewrites a terminal line -- or a megabyte of anything is dropped for the route this process
    /// composes itself. Both found by an independent review pass.
    #[tokio::test]
    async fn a_success_body_that_disagrees_or_would_rewrite_the_terminal_is_not_printed() {
        let scratch = temp("hostile-success");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        let publish = |platform: &'static str| Publish {
            registry: "http://r.test",
            archive: &archive,
            platform,
            token: "t",
        };

        // A digest that is not the archive's: refused, naming the plugin.
        let wrong = Canned::new(201, r#"{"url":"/registry/v1/x","sha256":"0000"}"#);
        let refused = publish_archive(wrong.as_ref(), &publish("any"))
            .await
            .expect_err("a different digest");
        assert!(refused.contains("different sha256"), "{refused}");
        assert!(refused.contains("hello-frame"), "{refused}");

        // A URL that would rewrite the line, and one that is not the route at all: both replaced by
        // the route this process can compose from what it already holds.
        let composed =
            "http://r.test/registry/v1/plugins/hello-frame/versions/1.0.0/download?platform=any";
        for hostile in [
            "/registry/v1/x\r\nrm -rf /",
            "https://evil.test/x",
            "not-even-a-path",
            &format!("/registry/v1/{}", "x".repeat(600)),
        ] {
            let http = Canned::new(
                201,
                &format!(
                    "{{\"url\":{},\"sha256\":\"{}\"}}",
                    serde_json::to_string(hostile).expect("json"),
                    archive.sha256
                ),
            );
            let published = publish_archive(http.as_ref(), &publish("any"))
                .await
                .expect("published");
            assert_eq!(published.url, composed, "{hostile:?}");
            assert!(!published.url.chars().any(char::is_control), "{hostile:?}");
        }
    }

    /// **The local cap is the registry's publish limit**, so an archive between the two limits is
    /// refused here rather than after a minted bearer and a 300 MiB upload.
    ///
    /// Asserted as a relation between the two constants rather than by writing 300 MiB to this
    /// machine's disk, which is the trade `install.rs`'s own cap tests make and for the same reason.
    #[test]
    fn the_local_archive_cap_is_the_registrys_and_not_the_unpacked_one() {
        assert_eq!(
            MAX_ARCHIVE_BYTES,
            256 * 1024 * 1024,
            "spec 4.3's publish limit"
        );
        const {
            assert!(
                MAX_UNPACKED_BYTES > MAX_ARCHIVE_BYTES,
                "the unpacked cap is the looser one, which is why it cannot stand in for this"
            )
        };
        let scratch = temp("over-cap");
        let archive = scratch.join("big.tgz");
        std::fs::write(&archive, b"x").expect("write");
        // The message a person would get, composed for the file they named.
        let refused = over_cap(&archive);
        assert!(
            refused.contains(&archive.display().to_string()),
            "{refused}"
        );
        assert!(
            refused.contains(&MAX_ARCHIVE_BYTES.to_string()),
            "{refused}"
        );
    }

    /// **The platform vocabulary is checked here**, before an upload, because a typo in a flag
    /// should not cost 256 MiB and a round trip. The registry's own answer is a `400` after the
    /// body has been offered.
    #[test]
    fn a_platform_outside_the_wires_vocabulary_is_refused_locally_and_names_the_words() {
        for good in PLATFORMS {
            assert_eq!(platform_word(good).expect(good), good);
        }
        for bad in [
            "",
            "win-x64",
            "windows-x64",
            "win32",
            "x64",
            "ANY",
            "linux-x86",
            "any ",
        ] {
            let refused = platform_word(bad).expect_err(bad);
            assert!(
                refused.contains("darwin-arm64"),
                "{bad}: the refusal lists the words: {refused}"
            );
        }
    }

    /// And the seven words are the schema's, not this file's opinion of them.
    #[test]
    fn the_platform_vocabulary_is_the_wires_own() {
        let schema = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/src/plugins.ts"),
        )
        .expect("the Zod source");
        let line = schema
            .lines()
            .find(|line| line.contains("export const PluginPlatform"))
            .expect("PluginPlatform");
        for platform in PLATFORMS {
            let (os, cpu) = platform.split_once('-').unwrap_or((platform, ""));
            assert!(line.contains(os), "{platform}: {line}");
            assert!(cpu.is_empty() || line.contains(cpu), "{platform}: {line}");
        }
        // And nothing outside the seven: the regex is two alternations, so its cross product is the
        // vocabulary and a count is enough to catch a word added on one side only.
        assert_eq!(
            PLATFORMS.len(),
            1 + 3 * 2,
            "any, plus three systems by two architectures"
        );
    }

    /// A base URL is held to a shape **before the token is attached to a request for it**: the
    /// caller's relay credential goes to whatever host this admits.
    #[test]
    fn a_registry_base_is_normalised_and_a_non_http_one_is_refused() {
        assert_eq!(
            registry_base("http://127.0.0.1:8792/").expect("base"),
            "http://127.0.0.1:8792"
        );
        assert_eq!(
            registry_base(" https://h/prefix// ").expect("base"),
            "https://h/prefix"
        );
        assert_eq!(
            registry_base(DEV_REGISTRY_URL).expect("the default is one"),
            DEV_REGISTRY_URL
        );
        assert!(
            registry_base("http://[::1]:8792/x").is_ok(),
            "a bracketed v6 authority is one"
        );
        for bad in [
            "",
            "h",
            "ftp://h",
            "file:///etc",
            "https://",
            "https://h?x",
            "https://h#f",
            "https://h/../x",
        ] {
            assert!(registry_base(bad).is_err(), "{bad}");
        }
        // Two an independent review pass added, and both are about refusing **before** an account
        // is resolved and a bearer minted for a URL that was never going to work.
        for bad in [
            // Userinfo: the transport never strips it, and a base is interpolated into every
            // refusal this file writes.
            "https://user:hunter2@h/prefix",
            "http://tok@h",
            // A port that is not a port. `HttpTransport::send` refuses these -- one round trip to
            // the relay too late.
            "http://h:not-a-port",
            "http://h:99999",
            "http://h:0",
            "http://h:",
            "http://::1:8792",
            "http://[]:8792",
            "http://[::1",
        ] {
            assert!(registry_base(bad).is_err(), "{bad}");
        }
        // And the refusal about a credential is not where the credential ends up.
        let refused = registry_base("https://user:hunter2@h/prefix").expect_err("userinfo");
        assert!(!refused.contains("hunter2"), "{refused}");
    }

    /// An archive that is not one, and a directory offered in place of one: refused by name, and
    /// no scratch directory is left behind.
    #[test]
    fn a_file_that_is_not_an_archive_is_refused_by_name() {
        let scratch = temp("not-an-archive");
        let junk = scratch.join("notes.txt");
        std::fs::write(&junk, b"this is not an archive").expect("write");
        let refused = read_archive(&junk).expect_err("refused");
        assert!(
            refused.contains("neither a .tar.gz nor a .zip"),
            "{refused}"
        );

        let absent = scratch.join("no-such-file.tgz");
        let missing = read_archive(&absent).expect_err("refused");
        assert!(missing.contains(&absent.display().to_string()), "{missing}");
    }

    /// **Two publishes given the same clock reading must not share a scratch directory.**
    ///
    /// `read_archive` unpacks into a `Staging` directory and removes it when it drops. That
    /// directory used to be named from the process id and the clock alone, and the clock ticks far
    /// slower than the nanosecond it is asked for -- measured on this machine at **1000 ns**, a
    /// microsecond. Two reads landing in the same tick therefore got **one** directory, and the
    /// first to finish deleted the other's unpacked tree; the loser reported a file "missing from
    /// the package" in a test that had packed it moments earlier
    /// (`a_409_says_that_version_is_already_published_and_exits_non_zero`, red on `main` for an
    /// hour, and only under the default multi-threaded runner -- one thread at a time it was green
    /// in 30 runs out of 30).
    ///
    /// # Why the clock is passed in rather than raced
    ///
    /// A threaded version of this test was written first and thrown away, because a barrier
    /// synchronises the *threads* and not the *clock read*: whether the sixteen actually get one
    /// tick is a property of the machine's clock, not of the code. On macOS, whose clock ticks at
    /// 1000 ns, that happened to be true often enough to pass CI -- but Linux's clock is finer, so
    /// the same test could pass on the very code it exists to catch. Pinning the reading makes the
    /// collision a certainty on every platform: two calls with one `nanos` must still differ, which
    /// they can only do through the counter.
    #[test]
    fn two_publishes_in_one_clock_tick_do_not_share_a_scratch_directory() {
        use std::collections::HashSet;

        // The same reading for every call, which is the interleaving the clock cannot tell apart.
        const SAME_TICK: u128 = 1_760_000_000_000_000_000;
        let staged: Vec<Staging> = (0..16)
            .map(|_| Staging::named(SAME_TICK).expect("a scratch directory"))
            .collect();

        let distinct: HashSet<&PathBuf> = staged.iter().map(|staging| &staging.0).collect();
        assert_eq!(
            distinct.len(),
            staged.len(),
            "sixteen publishes in one tick collided; a clock alone is not an identity"
        );
    }

    /// **A `./` root entry is refused here**, which is the archive `tar -czf x.tgz .` writes.
    ///
    /// The registry's Go unpacker refuses it and so does the daemon's, deliberately: a package's
    /// `manifest.json` is at the archive's *root*. Refusing it locally is what turns a 256 MiB
    /// upload and a `422` into an immediate sentence. `cadre plugin pack` never writes one -- see
    /// `plugin_verb`'s own test -- so this is about an archive built by hand.
    #[test]
    fn an_archive_with_a_dot_root_entry_is_refused_before_anything_is_uploaded() {
        let scratch = temp("dot-root");
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        let mut header = tar::Header::new_gnu();
        header.set_size(0);
        header.set_mode(0o755);
        header.set_entry_type(tar::EntryType::Directory);
        builder
            .append_data(&mut header, "./", std::io::empty())
            .expect("root entry");
        let archive = scratch.join("dot-root.tgz");
        std::fs::write(
            &archive,
            builder.into_inner().expect("tar").finish().expect("gzip"),
        )
        .expect("write");

        let refused = read_archive(&archive).expect_err("a `./` root entry is not a package");

        assert!(
            refused.contains(&archive.display().to_string()),
            "{refused}"
        );
    }

    /// The publisher prefix a `404` names, for both id shapes.
    #[test]
    fn the_publisher_prefix_is_the_part_before_the_first_dot() {
        assert_eq!(publisher_of("cadretest.hello-frame"), "cadretest");
        assert_eq!(publisher_of("hello-frame"), "hello-frame");
    }

    // -----------------------------------------------------------------------------------------
    // --github-oidc
    // -----------------------------------------------------------------------------------------

    const REQUEST_TOKEN: &str = "ghs-request-token-0123456789";

    fn actions_env(url: &str) -> impl Fn(&str) -> Option<String> + '_ {
        move |name| match name {
            "ACTIONS_ID_TOKEN_REQUEST_URL" => Some(url.to_string()),
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN" => Some(REQUEST_TOKEN.to_string()),
            _ => None,
        }
    }

    /// Inside a job: the audience is appended to GitHub's URL, the request token is a header, and
    /// the answer's `value` is the token.
    #[tokio::test]
    async fn github_oidc_asks_for_the_registrys_audience_with_the_request_token_as_a_header() {
        let http = Canned::new(200, r#"{"count":1,"value":"eyJ.oidc.token"}"#);
        let env = actions_env("https://pipelines.example/token?api-version=2.0");
        let token = github_oidc_token(http.as_ref(), &env, DEFAULT_OIDC_AUDIENCE)
            .await
            .expect("a token");
        assert_eq!(token, "eyJ.oidc.token");
        let seen = http.only();
        assert_eq!(seen.method, "GET");
        assert_eq!(
            seen.url,
            "https://pipelines.example/token?api-version=2.0&audience=cadre-registry"
        );
        assert_eq!(
            header(&seen, "authorization").as_deref(),
            Some(format!("bearer {REQUEST_TOKEN}").as_str())
        );
        assert!(
            !seen.url.contains(REQUEST_TOKEN),
            "the request token is in the URL"
        );

        // A URL with no query gets `?`, and an audience that is a URL is percent-encoded.
        let http = Canned::new(200, r#"{"value":"t2"}"#);
        let env = actions_env("https://pipelines.example/token");
        github_oidc_token(http.as_ref(), &env, "https://relay.example.com")
            .await
            .expect("a token");
        assert_eq!(
            http.only().url,
            "https://pipelines.example/token?audience=https%3A%2F%2Frelay.example.com"
        );
    }

    /// Outside Actions nothing is sent, and the refusal says what the job needs.
    #[tokio::test]
    async fn github_oidc_outside_actions_refuses_without_a_request() {
        let http = Canned::new(200, r#"{"value":"t"}"#);
        let refused = github_oidc_token(http.as_ref(), &|_| None, DEFAULT_OIDC_AUDIENCE)
            .await
            .expect_err("refused");
        assert!(refused.contains("id-token: write"), "{refused}");
        assert!(
            http.seen.lock().expect("seen").is_empty(),
            "a request was sent"
        );
    }

    /// A refusal from GitHub never prints the request token, even when the body echoes it; and a
    /// 200 without a token is an error, not an empty bearer.
    #[tokio::test]
    async fn github_oidc_never_prints_the_request_token_and_refuses_an_empty_answer() {
        let echo = format!(r#"{{"error":"bad bearer {REQUEST_TOKEN}"}}"#);
        let http = Canned::new(403, &echo);
        let env = actions_env("https://pipelines.example/token");
        let refused = github_oidc_token(http.as_ref(), &env, DEFAULT_OIDC_AUDIENCE)
            .await
            .expect_err("refused");
        assert!(refused.contains("403"), "{refused}");
        assert!(!refused.contains(REQUEST_TOKEN), "leaked: {refused}");

        // Echoed across the 200-character cut `detail` makes: the sweep must see the token whole.
        let padded = format!(r#"{{"error":"{}{REQUEST_TOKEN}"}}"#, "x".repeat(190));
        let http = Canned::new(403, &padded);
        let cut = github_oidc_token(http.as_ref(), &env, DEFAULT_OIDC_AUDIENCE)
            .await
            .expect_err("refused");
        assert!(!cut.contains(&REQUEST_TOKEN[..8]), "a prefix leaked: {cut}");

        let http = Canned::new(200, r#"{"value":""}"#);
        let empty = github_oidc_token(http.as_ref(), &env, DEFAULT_OIDC_AUDIENCE)
            .await
            .expect_err("refused");
        assert!(empty.contains("without a token"), "{empty}");
    }

    /// `--oidc-audience` means nothing without `--github-oidc`, and `--relay-url` names an account
    /// the workflow mode does not use.
    #[test]
    fn github_oidc_flags_parse_only_in_sensible_combinations() {
        use clap::Parser as _;
        let parse = |args: &[&str]| {
            crate::cli::Cli::try_parse_from(
                ["cadre", "plugin", "publish", "x.tgz"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
        };
        assert!(parse(&["--github-oidc"]).is_ok());
        assert!(parse(&["--github-oidc", "--oidc-audience", "a"]).is_ok());
        assert!(parse(&["--oidc-audience", "a"]).is_err());
        assert!(parse(&["--github-oidc", "--relay-url", "https://r.example"]).is_err());
    }

    // -----------------------------------------------------------------------------------------
    // Schema-version handshake (#1103)
    // -----------------------------------------------------------------------------------------

    #[tokio::test]
    async fn schema_check_accepts_a_registry_advertising_the_archives_kinds_and_permissions() {
        let scratch = temp("schema-ok");
        let archive = read_archive(&packed(&scratch)).expect("reads");
        assert!(
            archive.contribution_kinds.iter().any(|k| k == "editor"),
            "fixture declares an editor contribution: {:?}",
            archive.contribution_kinds
        );

        let http = Canned::new(
            200,
            r#"{"sha256":"abc","contributionKinds":["editor","panelSection"],"permissions":["network","panel","data:git"]}"#,
        );
        check_registry_schema(http.as_ref(), "http://r.test", &archive)
            .await
            .expect("accepted");
        let req = http.only();
        assert_eq!(req.method, "GET");
        assert_eq!(req.url, "http://r.test/registry/v1/schema");
        assert_eq!(header(&req, "authorization"), None);
    }

    #[tokio::test]
    async fn schema_check_refuses_early_when_registry_lacks_required_kind_or_permission() {
        let archive = LocalArchive {
            plugin_id: "cadre.git-panel".to_string(),
            version: "0.1.0".to_string(),
            contribution_kinds: vec!["panelSection".to_string()],
            permissions: vec!["data:git".to_string(), "panel".to_string()],
            sha256: "0".repeat(64),
            content_type: "application/gzip",
            bytes: Vec::new(),
        };
        let outdated = Canned::new(
            200,
            r#"{"sha256":"old","contributionKinds":["editor","widget","theme","service"],"permissions":["network","storage","downloads"]}"#,
        );
        let err = check_registry_schema(outdated.as_ref(), "https://registry.example", &archive)
            .await
            .expect_err("outdated registry must be refused");
        assert!(err.contains("cadre.git-panel 0.1.0"), "{err}");
        assert!(err.contains("panelSection"), "{err}");
        assert!(err.contains("data:git"), "{err}");
        assert!(err.contains("panel"), "{err}");
        assert!(err.contains("redeploy cadre-registry"), "{err}");
    }

    #[tokio::test]
    async fn schema_check_degrades_gracefully_for_older_registries_without_the_route() {
        let archive = LocalArchive {
            plugin_id: "cadre.git-panel".to_string(),
            version: "0.1.0".to_string(),
            contribution_kinds: vec!["panelSection".to_string()],
            permissions: vec!["panel".to_string()],
            sha256: "0".repeat(64),
            content_type: "application/gzip",
            bytes: Vec::new(),
        };
        for (status, body) in [
            (404, r#"{"error":"not found"}"#),
            (405, ""),
            (200, "not-json"),
        ] {
            let http = Canned::new(status, body);
            check_registry_schema(http.as_ref(), "https://registry.example", &archive)
                .await
                .unwrap_or_else(|err| panic!("status {status} should degrade gracefully: {err}"));
        }
    }
}
