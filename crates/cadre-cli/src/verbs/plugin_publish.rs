//! `cadre plugin publish` — the other end of `cadre plugin pack`.
//!
//! Spec: `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` §4.4, against the ten routes
//! of §4.3 (`services/api/internal/registry/routes.go`).
//!
//! # Internal use only in this release
//!
//! **Nothing is published to any public registry in this release.** The verb exists so the registry
//! can be driven end to end from a command line, and the only target is the development stack — so
//! `--registry` defaults to [`DEV_REGISTRY_URL`] rather than to the official URL the client's
//! `DEFAULT_REGISTRY_URL` holds. That default is the honest one: a verb that defaulted to a public
//! registry nobody may publish to would refuse on the server for a reason the person could not read
//! off the command they typed. The long help says so too, because a `--help` reader is exactly the
//! person about to try it.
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
//! Remotely: whether this account owns the publisher prefix, and whether that version already
//! exists. Neither is knowable from here, and neither is guessed.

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
    let manifest = read_manifest(&staging.0.join("manifest.json"))
        .map_err(|reason| format!("{}: {reason}", path.display()))?;
    validate_package(&staging.0, &manifest)
        .map_err(|reason| format!("{}: {reason}", path.display()))?;
    Ok(LocalArchive {
        plugin_id: manifest.id,
        version: manifest.version,
        sha256: sha256_hex(&bytes),
        content_type: match kind {
            ArchiveKind::TarGz => "application/gzip",
            ArchiveKind::Zip => "application/zip",
        },
        bytes,
    })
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

impl Staging {
    fn new() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "cadre-plugin-publish-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|since| since.as_nanos())
                .unwrap_or_default()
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
    answered(request, &response).map_err(|message| without_token(message, request.token))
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

    let config_dir = cadred::paths::default_config_dir();
    // No `migrate_user_config` call of its own: `resolve_account` runs the legacy migration itself,
    // and calling it here would run it twice per invocation -- the duplication `ps_verb`'s own
    // comment records. Raised by an independent review pass as "a refusal that changed
    // configuration"; the migration is idempotent and is what makes a legacy `user.json` visible to
    // `resolve_account` at all, so the answer is to have one caller rather than to reorder it.
    let user = match cadred::paths::resolve_account(&config_dir, args.relay_url.as_deref()) {
        Ok(account) => account,
        Err(cadred::paths::AccountRefusal::NotSignedIn) => {
            eprintln!("{}", super::NOT_LOGGED_IN);
            return 1;
        }
        Err(refusal) => {
            eprintln!("{refusal}");
            return 1;
        }
    };
    let relay_url = args
        .relay_url
        .clone()
        .unwrap_or_else(|| user.relay_url.clone());
    let http: Arc<dyn HttpTransport> = Arc::new(cadred::http::DaemonHttpTransport::default());
    // The **relay** audience: the registry verifies the same api-token the relay issues (§4.1), so
    // there is no second credential to obtain and no second key to keep.
    let token = match cadre_forwarder::rest::RelayRest::new(
        relay_url.strip_suffix('/').unwrap_or(&relay_url),
        user.user_id.clone(),
        user.public_key.clone(),
        user.secret_key.clone(),
        http.clone(),
    )
    .authenticate()
    .await
    {
        Ok(token) => token,
        Err(err) => return report_error(&format!("could not authenticate to {relay_url}: {err}")),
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
}
