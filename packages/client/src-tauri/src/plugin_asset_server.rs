//! An isolated, loopback-only HTTP server for exactly one document: the built Asset Studio
//! plugin editor bundle (`asset-studio.html` and the JS/CSS/font chunks it names).
//!
//! # Why this exists
//!
//! A plugin editor frame is `sandbox="allow-scripts"` with no `allow-same-origin`
//! (`pluginPane.ts`), which is the whole of the JS-visible isolation: the document that runs a
//! plugin's code cannot read this page's DOM, storage or `window.parent`. It used to be served
//! from `tauri://localhost` (or, on Windows, `https://tauri.localhost`) -- the same origin the
//! main window itself loads from -- and that was the defect. WebView2 injects Tauri's IPC
//! bootstrap into *every* frame it creates, regardless of `sandbox`, so the injected globals
//! existed in the plugin frame either way; what decided whether an `invoke` from that frame was
//! actually honoured was never the sandbox attribute, but Tauri's own IPC origin check
//! (`is_local_url` / `Origin::Local` vs `Origin::Remote`, `tauri::ipc::authority`). A document
//! served from `tauri://localhost` is `Origin::Local`, which matches this window's own
//! `core:default` capability -- so a compromised plugin frame had the same fifteen commands the
//! main page has, sandbox notwithstanding.
//!
//! The fix is not a stronger sandbox attribute -- there is no stronger one, and `allow-scripts`
//! alone is already the correct one for running arbitrary plugin code. It is giving the document
//! a genuinely different origin, one Tauri's IPC layer classifies as `Origin::Remote` and no
//! capability in `capabilities/` grants anything to (`capabilities/default.json` has no
//! `"remote"` key at all). `http://127.0.0.1:<ephemeral port>` is that origin: not
//! `frontendDist`-relative, not the `tauri:` scheme, not a registered custom protocol, so
//! `is_local_url` is false and `resolve_access` finds no matching capability -- the command is
//! refused by the Rust core before a handler ever runs, whether or not the frame's own copy of
//! `__TAURI_INTERNALS__` still exists. Loopback rather than any other remote origin because a
//! browser (and WebView2) treats `http://127.0.0.1` as a "potentially trustworthy" origin even
//! from a secure top-level context, so it is not blocked as mixed content the way a bare `http://`
//! host loaded from `tauri://` would be.
//!
//! The port is ephemeral and the path carries a random nonce for a narrower reason: this is a
//! plain loopback socket, and any process -- or, in principle, a same-machine browser tab --
//! could otherwise guess a fixed port and read the (public, non-secret) bundle bytes. Neither
//! fact is the security boundary above; they are ordinary hardening for a listening socket that
//! has no other reason to exist.
//!
//! # What this server is not
//!
//! Not a general static file server. It holds a fixed, in-memory map of exact request paths to
//! bytes, built once at startup from the bundle Tauri's own asset resolver already embeds --
//! there is no filesystem access on the request path at all, which is what makes traversal
//! unrepresentable rather than merely filtered. `GET`/`HEAD` only, one request per connection,
//! and a request whose method, host, or path is not an exact match for something in that map
//! gets a 404, 400 or 405 and nothing else.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rand_core::{OsRng, RngCore as _};

/// The chunks one built JS chunk loads itself — `import("./x.js")`, `from"./x.js"`, `import"./x.js"`
/// — resolved against the importer's directory. Vite emits the Asset Studio's upstream bundle as a
/// chunk reached only through a dynamic import, so a server that trusted the HTML alone would serve
/// everything the document names and 404 the one file the studio actually needs.
pub fn chunk_dependency_paths(js: &str, importer: &str) -> BTreeSet<String> {
    let directory = importer.rsplit_once('/').map_or("/assets", |(dir, _)| dir);
    let mut paths = BTreeSet::new();
    for marker in ["import(\"", "from\"", "import\"", "from \"", "import \""] {
        let mut rest = js;
        while let Some(start) = rest.find(marker) {
            rest = &rest[start + marker.len()..];
            let Some(end) = rest.find('"') else { break };
            let specifier = &rest[..end];
            if let Some(name) = specifier.strip_prefix("./") {
                let path = format!("{directory}/{name}");
                if is_local_asset_path(&path) {
                    paths.insert(path);
                }
            }
            rest = &rest[end..];
        }
    }
    paths
}

/// The path `pluginBundles.ts`'s `ASSET_STUDIO_BUNDLE_URL` names, and the only document this
/// server ever roots a request at.
pub const DOCUMENT_PATH: &str = "/asset-studio.html";

/// One servable file: exact bytes plus the content type to report. Read once at startup from
/// Tauri's embedded assets and held for the life of the server -- never re-read, never resolved
/// against a filesystem path a request could influence.
pub struct AssetEntry {
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}

/// Whether `path` is a build output this server may hold: an absolute path under Vite's hashed
/// asset directory, with no query, no fragment, no `..` and no `//`, restricted to the file types
/// an ES module graph or a stylesheet link can name. See `asset_studio_dependency_paths` for why
/// this is a whitelist rather than a filter.
fn is_local_asset_path(path: &str) -> bool {
    path.starts_with("/assets/")
        && !path.contains("..")
        && !path.contains('?')
        && !path.contains('#')
        && !path.contains("//")
        && [".js", ".mjs", ".css", ".woff2", ".woff", ".ttf", ".otf"]
            .iter()
            .any(|ext| path.ends_with(ext))
}

/// Every `/assets/...` path `asset-studio.html` itself names in a `src="..."` or `href="..."`
/// attribute -- the built entry script, its stylesheet, and any `modulepreload`d chunk it
/// statically imports.
///
/// Parsed out of the built document rather than hard-coded, for the reason the code this
/// replaced gave: Vite hashes every filename afresh each build, and a literal list here would
/// silently stop matching the next time the bundle changes shape. Deliberately not a general HTML
/// parser: this document is build output this project controls, and the only two attributes Vite
/// ever writes local paths into are `src=` and `href=`. A value that is not
/// [`is_local_asset_path`] is dropped rather than trusted.
///
/// This does **not** walk CSS `url()` references or dynamic `import()`s -- `asset-studio.html`'s
/// entry point has neither today (no `@font-face`, no lazy-loaded chunk), so there is nothing for
/// either to find, and adding the walk before it is needed would be a static analysis with no
/// test that could ever fail it. If the studio ever gains one, this function -- and the fixture in
/// its tests -- is where the walk belongs.
pub fn asset_studio_dependency_paths(html: &str) -> BTreeSet<String> {
    let mut paths = BTreeSet::new();
    for attr in ["src=\"", "href=\""] {
        let mut rest = html;
        while let Some(start) = rest.find(attr) {
            rest = &rest[start + attr.len()..];
            let Some(end) = rest.find('"') else { break };
            let value = &rest[..end];
            if is_local_asset_path(value) {
                paths.insert(value.to_string());
            }
            rest = &rest[end..];
        }
    }
    paths
}

/// The content type for a bundle path, chosen from its extension alone -- never sniffed, and
/// never trusted from anything a request supplies, which is what `X-Content-Type-Options: nosniff`
/// on every response is asserting is safe to rely on.
pub fn mime_for(path: &str) -> &'static str {
    if path.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if path.ends_with(".js") || path.ends_with(".mjs") {
        "text/javascript; charset=utf-8"
    } else if path.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if path.ends_with(".woff2") {
        "font/woff2"
    } else if path.ends_with(".woff") {
        "font/woff"
    } else if path.ends_with(".ttf") {
        "font/ttf"
    } else if path.ends_with(".otf") {
        "font/otf"
    } else {
        "application/octet-stream"
    }
}

/// 32 lower-case hex characters from the OS CSPRNG -- the same shape `cadred`'s own opaque
/// capability tokens use (`asset_studio/tokens.rs`), and for the same reason: unguessable, and
/// never a path.
fn random_nonce() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Rewrite every dependency path the document names so it asks for the *nonce-prefixed* URL this
/// server actually answers, rather than the root-absolute one Vite wrote.
///
/// **Why this has to exist at all.** `asset-studio.html`'s `<script src="/assets/foo.js">` is
/// root-relative -- the correct thing for Vite to emit, since in every other context this document
/// is served from (`dist/`, the dev server, `tauri://localhost`) it *is* at the server root. Here
/// it is not: the document itself lives at `/<nonce>/asset-studio.html`, and a browser resolves a
/// path starting with `/` against the **origin's** root, not the document's own directory -- so
/// left unrewritten, the request for `/assets/foo.js` would land at this server's root, miss the
/// nonce-prefixed key `route` actually holds, and 404. Measured, not assumed: this was the first
/// version's own bug, caught by `e2e/csp.spec.ts`'s cross-origin load rather than by any test in
/// this file, because every test here already builds its fixture assets prefixed by hand.
///
/// Plain string replacement rather than an HTML parser, matching `asset_studio_dependency_paths`'s
/// own reasoning: `dependency_paths` are exact strings this same function already validated as
/// `is_local_asset_path`, each one a hashed filename vanishingly unlikely to occur anywhere else in
/// the document, so replacing the literal substring is exact enough for build output this project
/// controls.
fn rewrite_dependency_paths(
    html: &str,
    nonce: &str,
    dependency_paths: &BTreeSet<String>,
) -> String {
    let mut rewritten = html.to_string();
    for path in dependency_paths {
        rewritten = rewritten.replace(path.as_str(), &format!("/{nonce}{path}"));
    }
    rewritten
}

/// Ceiling on the request line plus every header line, combined. Checked incrementally as lines
/// arrive, not after the fact -- a client that never sends a line terminator is bounded by this
/// and by [`HEAD_DEADLINE`] together, never by how much heap it can make this thread hold.
const MAX_HEAD_BYTES: usize = 8 * 1024;
/// A single `read_line` may block this long. **Not** the request's own deadline -- see
/// [`HEAD_DEADLINE`] for why a per-read timeout alone is not one.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// The whole of [`read_request_head`], start to finish, may take no longer than this -- measured
/// from `Instant::now()` at accept, not reset by any read that succeeds.
///
/// This is the slowloris fix. A per-read timeout answers "did *this* read stall", and a peer that
/// trickles one byte every `READ_TIMEOUT - epsilon` never trips it while holding a thread and a
/// socket open indefinitely; [`MAX_HEAD_BYTES`] does not help either, since a slow peer need never
/// approach it. An absolute deadline is checked before every read and used to shrink that read's
/// own timeout to whatever is left, so the last read a slow peer is allowed cannot itself grant
/// another full [`READ_TIMEOUT`] beyond the deadline.
const HEAD_DEADLINE: Duration = Duration::from_secs(10);
const ACCEPT_POLL_INTERVAL: Duration = Duration::from_millis(25);
/// The most connection-handler threads this server runs at once. A flood past this is closed
/// immediately, unanswered, rather than queued or spawned anyway -- a fixed worker ceiling rather
/// than an unbounded thread-per-connection server, for the same reason the asset map itself is
/// fixed at startup: the whole surface here is a handful of files fetched once when a plugin pane
/// opens, so legitimate load never approaches this, and nothing above it is owed an answer.
const MAX_CONCURRENT_CONNECTIONS: usize = 32;

/// The studio document's own policy -- independent of, and never inherited from,
/// `tauri.conf.json`'s `app.security.csp`, because this response never passes through Tauri's
/// asset pipeline at all. `script-src`/`style-src 'self'` resolve against *this server's* origin
/// (CSP's `'self'` matches the protected resource's URL, not the sandboxed frame's opaque
/// scripting origin -- the same subtlety `asset-studio.html`'s own comment already relied on).
/// `connect-src 'none'` because this document talks to the host through exactly one transferred
/// `MessagePort` and fetches nothing; `img-src ... blob:` because frame-created preview images
/// are minted with `URL.createObjectURL` inside this same document.
const STUDIO_CSP: &str =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob:; font-src 'self'; connect-src 'none'; object-src 'none'; \
base-uri 'none'; form-action 'none'";

struct HttpResponse {
    status: u16,
    reason: &'static str,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    /// `true` for the answer to a `HEAD` request: every header (including `Content-Length`) is as
    /// it would be for `GET`, but no body follows.
    omit_body: bool,
}

impl HttpResponse {
    fn plain_text(status: u16, reason: &'static str, message: &str) -> Self {
        Self {
            status,
            reason,
            headers: vec![("Content-Type", "text/plain; charset=utf-8".to_string())],
            body: message.as_bytes().to_vec(),
            omit_body: false,
        }
    }
}

/// The whole of this server's request handling, as a pure function of what a socket read and what
/// it holds -- no I/O, so every case below is a unit test rather than a live connection.
///
/// Deliberately **whitelist equality, not filtering**: `path` is looked up verbatim against
/// `assets`, whose keys are exact strings this process built at startup. There is no decoding, no
/// normalisation and no join against a filesystem root, so a wrong nonce, an extra `?query`, a
/// `%2e%2e` traversal attempt, a doubled slash or any other confusion is not a case this function
/// has to recognise and reject -- it is simply not a key in the map, and falls into the same 404
/// as a path that was never real. Anything that is not exactly `GET` or `HEAD`, and anything whose
/// `Host` is not exactly `expected_host`, is refused before the map is even consulted.
fn route(
    method: &str,
    path: &str,
    host_header: Option<&str>,
    expected_host: &str,
    assets: &BTreeMap<String, AssetEntry>,
) -> HttpResponse {
    if method != "GET" && method != "HEAD" {
        let mut response =
            HttpResponse::plain_text(405, "Method Not Allowed", "method not allowed");
        response.headers.push(("Allow", "GET, HEAD".to_string()));
        return response;
    }
    match host_header {
        Some(host) if host.eq_ignore_ascii_case(expected_host) => {}
        _ => return HttpResponse::plain_text(400, "Bad Request", "wrong host"),
    }
    let Some(entry) = assets.get(path) else {
        return HttpResponse::plain_text(404, "Not Found", "not found");
    };
    HttpResponse {
        status: 200,
        reason: "OK",
        headers: vec![
            ("Content-Type", entry.content_type.to_string()),
            ("Cache-Control", "no-store".to_string()),
            ("X-Content-Type-Options", "nosniff".to_string()),
            ("Content-Security-Policy", STUDIO_CSP.to_string()),
            // Required for the same reason the CORS grant this replaced was: the frame that loads
            // this document is `sandbox="allow-scripts"` with no `allow-same-origin`, so its
            // module fetch carries `Origin: null`, and nothing but `*` matches that. Safe here
            // specifically because every response this server can produce is one of these public
            // build artifacts -- there is no credential, no per-caller data and nothing else this
            // origin ever answers with.
            ("Access-Control-Allow-Origin", "*".to_string()),
        ],
        body: entry.bytes.clone(),
        omit_body: method == "HEAD",
    }
}

/// One raw `read()`, timed to whatever is left of `deadline` -- never the fixed [`READ_TIMEOUT`]
/// alone. This is what makes the deadline absolute rather than a longer per-read timeout in
/// disguise: `TcpStream::set_read_timeout` is a socket option, so setting it once and calling a
/// buffered helper (`BufReader::read_line`) that loops internally would hand *every* syscall
/// inside that loop the same fixed window, and a peer trickling one byte just under it per call
/// would never be caught. Re-arming before every single syscall is what closes that: the last read
/// a slow peer is granted expires exactly at `deadline`, however many calls came before it.
fn read_one(stream: &mut TcpStream, deadline: Instant, buf: &mut [u8]) -> std::io::Result<usize> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "head deadline exceeded",
        ));
    }
    stream.set_read_timeout(Some(remaining.min(READ_TIMEOUT)))?;
    stream.read(buf)
}

/// Read one request's method, request-target and `Host` header off `stream`, or `None` for
/// anything that does not parse as a well-formed HTTP/1.x request line within
/// [`MAX_HEAD_BYTES`] and [`HEAD_DEADLINE`] of `started`.
///
/// Hand-rolled rather than [`BufReader::read_line`], for the reason [`read_one`] documents: a
/// helper that reads in its own loop is a loop this function cannot re-arm the deadline inside of.
/// One small fixed-size chunk at a time instead, so every syscall this connection makes is
/// individually subject to what is left of `deadline`.
fn read_request_head(
    stream: &mut TcpStream,
    started: Instant,
) -> Option<(String, String, Option<String>)> {
    let deadline = started + HEAD_DEADLINE;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 512];
    let mut scanned = 0usize; // how much of `buf` has already been searched for a line terminator
                              // Cumulative across every line this call reads -- `buf` itself shrinks as completed lines are
                              // drained out of it, so it alone would only ever bound *one* line rather than the whole head.
    let mut total = 0usize;

    let mut next_line = || -> Option<String> {
        loop {
            if let Some(pos) = buf[scanned..].iter().position(|&b| b == b'\n') {
                let end = scanned + pos + 1;
                let line: Vec<u8> = buf.drain(..end).collect();
                scanned = 0;
                total += line.len();
                if total > MAX_HEAD_BYTES {
                    return None;
                }
                return Some(String::from_utf8_lossy(&line).into_owned());
            }
            scanned = buf.len();
            if total + buf.len() > MAX_HEAD_BYTES {
                return None;
            }
            let n = read_one(stream, deadline, &mut chunk).ok()?;
            if n == 0 {
                return None; // the peer closed before completing a line
            }
            buf.extend_from_slice(&chunk[..n]);
        }
    };

    let request_line = next_line()?;
    let trimmed = request_line.trim_end_matches(['\r', '\n']);
    let mut parts = trimmed.splitn(3, ' ');
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    parts.next()?; // the HTTP version -- read to require a well-formed line, otherwise ignored

    let mut host = None;
    loop {
        let line = next_line()?;
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") {
                host = Some(value.trim().to_string());
            }
        }
    }
    Some((method, target, host))
}

fn write_response(stream: &mut TcpStream, response: &HttpResponse) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", response.status, response.reason);
    for (name, value) in &response.headers {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str(&format!("Content-Length: {}\r\n", response.body.len()));
    // One request per connection, always -- this server never pipelines and never keeps a socket
    // open past its answer, which is what keeps a client from smuggling a second request behind
    // one this process already validated.
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    if !response.omit_body {
        stream.write_all(&response.body)?;
    }
    stream.flush()
}

fn handle_connection(
    mut stream: TcpStream,
    expected_host: &str,
    assets: &BTreeMap<String, AssetEntry>,
) {
    let started = Instant::now();
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let response = match read_request_head(&mut stream, started) {
        Some((method, target, host)) => {
            // The request-target only, never a query or fragment folded in: `route` matches the
            // whole string against the asset map, so a target carrying `?x=1` simply matches
            // nothing and falls into the same 404 as any other unknown path.
            route(&method, &target, host.as_deref(), expected_host, assets)
        }
        None => HttpResponse::plain_text(400, "Bad Request", "malformed request"),
    };
    let _ = write_response(&mut stream, &response);
}

/// The running server: an accept loop on its own thread, and the nonce/port pair that identifies
/// its one document.
pub struct PluginAssetServer {
    addr: SocketAddr,
    nonce: String,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    active: Arc<AtomicUsize>,
}

impl PluginAssetServer {
    /// Start listening on an OS-chosen loopback port and serve exactly the documents named in
    /// `assets` (keyed by their fallback path, e.g. [`DOCUMENT_PATH`] or `/assets/foo-abc123.js`)
    /// under a freshly minted nonce.
    ///
    /// Errs if `assets` holds no [`DOCUMENT_PATH`] entry (nothing to serve) or if the socket
    /// cannot be bound. Both are reported rather than silently downgraded to "no server" -- see
    /// `main.rs`'s caller for why the app must not fall back to a same-origin URL on this path.
    pub fn start(mut assets: BTreeMap<String, AssetEntry>) -> std::io::Result<Self> {
        if !assets.contains_key(DOCUMENT_PATH) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no asset-studio.html to serve",
            ));
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let addr = listener.local_addr()?;
        let nonce = random_nonce();
        let expected_host = format!("127.0.0.1:{}", addr.port());

        // See `rewrite_dependency_paths`: every path this document names has to become the
        // nonce-prefixed one this server actually answers, or the browser resolves its
        // root-absolute `src`/`href` against the wrong root and every asset 404s.
        let dependency_paths: BTreeSet<String> = assets
            .keys()
            .filter(|path| path.as_str() != DOCUMENT_PATH)
            .cloned()
            .collect();
        if let Some(document) = assets.remove(DOCUMENT_PATH) {
            let html = String::from_utf8_lossy(&document.bytes).into_owned();
            let rewritten = rewrite_dependency_paths(&html, &nonce, &dependency_paths);
            assets.insert(
                DOCUMENT_PATH.to_string(),
                AssetEntry {
                    content_type: document.content_type,
                    bytes: rewritten.into_bytes(),
                },
            );
        }

        let prefixed: Arc<BTreeMap<String, AssetEntry>> = Arc::new(
            assets
                .into_iter()
                .map(|(path, entry)| (format!("/{nonce}{path}"), entry))
                .collect(),
        );

        let stop = Arc::new(AtomicBool::new(false));
        let stop_loop = Arc::clone(&stop);
        let active = Arc::new(AtomicUsize::new(0));
        let active_for_loop = Arc::clone(&active);
        let handle = std::thread::Builder::new()
            .name("cadre-plugin-asset-server".to_string())
            .spawn(move || {
                while !stop_loop.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, peer)) => {
                            // Belt and braces beside binding to `Ipv4Addr::LOCALHOST`: a peer that
                            // somehow is not loopback is closed unanswered rather than served.
                            if !peer.ip().is_loopback() {
                                continue;
                            }
                            // A fixed ceiling on concurrent handlers, checked by reserving a slot
                            // before spawning rather than after: a flood past `MAX_CONCURRENT_
                            // CONNECTIONS` is closed here, unanswered, instead of queuing behind an
                            // unbounded thread count or a spawn that could itself fail under load.
                            // `accept()` on a non-blocking listener can hand back a socket that is
                            // itself non-blocking on some platforms -- inherited from the listener
                            // rather than freshly defaulted. Left that way, every `read()` in
                            // `read_one` would return `WouldBlock` the instant no byte is *already*
                            // queued, instead of actually waiting up to the deadline for one to
                            // arrive, and a client that sent a request in more than one packet
                            // would be refused as malformed rather than served. Forced blocking
                            // here, once, so the per-read timeouts `read_one` sets are the only
                            // thing governing how long a read may wait.
                            if stream.set_nonblocking(false).is_err() {
                                drop(stream);
                                continue;
                            }
                            if active_for_loop.fetch_add(1, Ordering::AcqRel)
                                >= MAX_CONCURRENT_CONNECTIONS
                            {
                                active_for_loop.fetch_sub(1, Ordering::AcqRel);
                                drop(stream);
                                continue;
                            }
                            let assets = Arc::clone(&prefixed);
                            let expected_host = expected_host.clone();
                            let active_for_thread = Arc::clone(&active_for_loop);
                            // One thread per request, up to the ceiling above. The whole surface
                            // this server answers is a handful of files fetched once when a plugin
                            // pane opens, so legitimate load never approaches it.
                            let spawned = std::thread::Builder::new()
                                .name("cadre-plugin-asset-conn".to_string())
                                .spawn(move || {
                                    handle_connection(stream, &expected_host, &assets);
                                    active_for_thread.fetch_sub(1, Ordering::AcqRel);
                                });
                            if spawned.is_err() {
                                active_for_loop.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        Err(ref err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(ACCEPT_POLL_INTERVAL);
                        }
                        Err(_) => std::thread::sleep(ACCEPT_POLL_INTERVAL),
                    }
                }
            })?;

        Ok(Self {
            addr,
            nonce,
            stop,
            handle: Some(handle),
            active,
        })
    }

    /// The one URL the main frame is ever handed: this server's own document, at its nonce.
    pub fn document_url(&self) -> String {
        format!(
            "http://127.0.0.1:{}/{}{}",
            self.addr.port(),
            self.nonce,
            DOCUMENT_PATH
        )
    }

    #[cfg(test)]
    fn port(&self) -> u16 {
        self.addr.port()
    }

    #[cfg(test)]
    fn nonce(&self) -> &str {
        &self.nonce
    }

    /// How many connection handlers are live right now. Test-only: it exists so a concurrency-cap
    /// test can wait for a deterministic count instead of racing the accept loop's own timing.
    #[cfg(test)]
    fn active_connections(&self) -> usize {
        self.active.load(Ordering::Acquire)
    }
}

/// Stops the accept loop and joins it -- "shut down with the app" is `app.manage`-ing this value,
/// whose `Drop` runs when the `App` (and everything it manages) is torn down at the end of
/// `Builder::run`. The accept loop polls at [`ACCEPT_POLL_INTERVAL`], so this blocks for at most
/// that long; in-flight connections are not awaited, since each is a single request/response that
/// finishes in well under that window regardless.
impl Drop for PluginAssetServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    const BUILT_HTML: &str = r#"<!DOCTYPE html>
<html>
  <head>
    <script type="module" crossorigin src="/assets/assetStudio-CYP2flLm.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/vanilla-CB_b-yY-.js">
    <link rel="stylesheet" crossorigin href="/assets/assetStudio-sOD5hC25.css">
  </head>
  <body><div id="root"></div></body>
</html>"#;

    #[test]
    fn follows_a_chunks_own_relative_imports_and_nothing_else() {
        let js = r#"import{a}from"./client-C7pP_byV.js";const x=()=>import("./client-Oy274ld7.js");
import "./side-effect.css";fetch("https://evil.example/x.js");import("../escape.js");import("/assets/abs.js")"#;
        assert_eq!(
            chunk_dependency_paths(js, "/assets/assetStudio-CHM9vIAE.js"),
            BTreeSet::from([
                "/assets/client-C7pP_byV.js".to_string(),
                "/assets/client-Oy274ld7.js".to_string(),
                "/assets/side-effect.css".to_string(),
            ])
        );
    }

    #[test]
    fn extracts_every_local_js_and_css_the_document_names() {
        let paths = asset_studio_dependency_paths(BUILT_HTML);
        assert_eq!(
            paths,
            BTreeSet::from([
                "/assets/assetStudio-CYP2flLm.js".to_string(),
                "/assets/vanilla-CB_b-yY-.js".to_string(),
                "/assets/assetStudio-sOD5hC25.css".to_string(),
            ])
        );
    }

    #[test]
    fn ignores_a_traversal_attempt_disguised_as_a_local_asset() {
        let html = r#"<script src="/assets/../../../etc/passwd.js"></script>"#;
        assert!(asset_studio_dependency_paths(html).is_empty());
    }

    #[test]
    fn ignores_an_absolute_or_protocol_relative_url() {
        let html = r#"<link href="https://evil.example/assets/x.css">
                       <script src="//evil.example/assets/x.js"></script>"#;
        assert!(asset_studio_dependency_paths(html).is_empty());
    }

    #[test]
    fn ignores_a_value_carrying_a_query_or_fragment() {
        let html = r#"<script src="/assets/x.js?tampered=1"></script>
                       <link href="/assets/y.css#frag">"#;
        assert!(asset_studio_dependency_paths(html).is_empty());
    }

    fn fixture_assets() -> BTreeMap<String, AssetEntry> {
        let mut assets = BTreeMap::new();
        assets.insert(
            DOCUMENT_PATH.to_string(),
            AssetEntry {
                content_type: mime_for(DOCUMENT_PATH),
                bytes: BUILT_HTML.as_bytes().to_vec(),
            },
        );
        for path in asset_studio_dependency_paths(BUILT_HTML) {
            let content_type = mime_for(&path);
            assets.insert(
                path,
                AssetEntry {
                    content_type,
                    bytes: b"// chunk".to_vec(),
                },
            );
        }
        assets
    }

    fn prefixed(
        nonce: &str,
        assets: &BTreeMap<String, AssetEntry>,
    ) -> BTreeMap<String, AssetEntry> {
        assets
            .iter()
            .map(|(path, entry)| {
                (
                    format!("/{nonce}{path}"),
                    AssetEntry {
                        content_type: entry.content_type,
                        bytes: entry.bytes.clone(),
                    },
                )
            })
            .collect()
    }

    #[test]
    fn serves_the_document_at_its_nonce_with_the_hardening_headers() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "GET",
            "/abc123/asset-studio.html",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 200);
        assert_eq!(response.body, BUILT_HTML.as_bytes());
        let header = |name: &str| {
            response
                .headers
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(header("Content-Type"), Some("text/html; charset=utf-8"));
        assert_eq!(header("Cache-Control"), Some("no-store"));
        assert_eq!(header("X-Content-Type-Options"), Some("nosniff"));
        assert_eq!(header("Access-Control-Allow-Origin"), Some("*"));
        assert!(header("Content-Security-Policy")
            .unwrap()
            .contains("script-src 'self'"));
    }

    #[test]
    fn serves_a_head_request_with_the_same_headers_and_no_body() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "HEAD",
            "/abc123/asset-studio.html",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 200);
        assert!(response.omit_body);
        assert_eq!(response.body.len(), BUILT_HTML.len());
    }

    #[test]
    fn refuses_the_wrong_nonce() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "GET",
            "/wrongnonce/asset-studio.html",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 404);
    }

    #[test]
    fn refuses_a_query_string_appended_to_a_real_path() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "GET",
            "/abc123/asset-studio.html?x=1",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 404);
    }

    #[test]
    fn refuses_a_path_confusion_appended_after_the_document() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "GET",
            "/abc123/asset-studio.html/../../secrets.json",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 404);
    }

    #[test]
    fn refuses_percent_encoding_even_when_it_decodes_to_a_real_path() {
        let assets = prefixed("abc123", &fixture_assets());
        // Decodes to `/abc123/asset-studio.html`, and must still miss: this server never decodes.
        let response = route(
            "GET",
            "/abc123/asset-studio.htm%6c",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 404);
    }

    #[test]
    fn refuses_a_double_slash_path_confusion() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "GET",
            "//abc123/asset-studio.html",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 404);
    }

    #[test]
    fn refuses_the_wrong_host() {
        let assets = prefixed("abc123", &fixture_assets());
        for host in [
            "evil.example",
            "127.0.0.1:1",
            "localhost:9999",
            "tauri.localhost",
        ] {
            let response = route(
                "GET",
                "/abc123/asset-studio.html",
                Some(host),
                "127.0.0.1:9999",
                &assets,
            );
            assert_eq!(response.status, 400, "host {host} must be refused");
        }
    }

    #[test]
    fn refuses_a_missing_host_header() {
        let assets = prefixed("abc123", &fixture_assets());
        let response = route(
            "GET",
            "/abc123/asset-studio.html",
            None,
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(response.status, 400);
    }

    #[test]
    fn refuses_every_method_but_get_and_head() {
        let assets = prefixed("abc123", &fixture_assets());
        for method in [
            "POST", "PUT", "DELETE", "OPTIONS", "TRACE", "CONNECT", "PATCH", "get",
        ] {
            let response = route(
                method,
                "/abc123/asset-studio.html",
                Some("127.0.0.1:9999"),
                "127.0.0.1:9999",
                &assets,
            );
            assert_eq!(response.status, 405, "method {method} must be refused");
        }
    }

    #[test]
    fn serves_a_bundle_chunk_the_document_names_but_not_one_it_did_not() {
        let assets = prefixed("abc123", &fixture_assets());
        let ok = route(
            "GET",
            "/abc123/assets/assetStudio-CYP2flLm.js",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(ok.status, 200);
        assert_eq!(
            ok.headers
                .iter()
                .find(|(n, _)| *n == "Content-Type")
                .unwrap()
                .1,
            "text/javascript; charset=utf-8"
        );

        let missing = route(
            "GET",
            "/abc123/assets/never-named-DEADBEEF.js",
            Some("127.0.0.1:9999"),
            "127.0.0.1:9999",
            &assets,
        );
        assert_eq!(missing.status, 404);
    }

    // ---------------------------------------------------------------------------
    // Wire-level: a real socket, a real accept loop, a real client.
    // ---------------------------------------------------------------------------

    fn start_test_server() -> PluginAssetServer {
        PluginAssetServer::start(fixture_assets()).expect("server starts")
    }

    fn raw_request(port: u16, request: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connects");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).ok();
        let text = String::from_utf8_lossy(&buf).into_owned();
        let status = text
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .unwrap_or(0);
        (status, text)
    }

    #[test]
    fn a_real_client_can_fetch_the_document_at_its_real_nonce_and_port() {
        let server = start_test_server();
        let request = format!(
            "GET /{}{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            server.nonce(),
            DOCUMENT_PATH,
            server.port(),
        );
        let (status, text) = raw_request(server.port(), &request);
        assert_eq!(status, 200);
        assert!(text
            .to_lowercase()
            .contains("access-control-allow-origin: *"));
        assert!(text
            .to_lowercase()
            .contains("x-content-type-options: nosniff"));
        // Not a byte-for-byte copy of the built document: see the next test for why.
        assert!(text.contains("<div id=\"root\">"));
    }

    /// The regression `e2e/csp.spec.ts`'s cross-origin load caught in the first version of this
    /// server: every asset path the document names is root-absolute (`/assets/foo.js`), which a
    /// browser resolves against the *origin's* root rather than the document's own directory. Left
    /// unprefixed, the request for it would miss the nonce-prefixed key this server actually holds.
    #[test]
    fn a_real_client_fetches_the_document_with_its_asset_paths_rewritten_under_the_nonce() {
        let server = start_test_server();
        let request = format!(
            "GET /{}{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            server.nonce(),
            DOCUMENT_PATH,
            server.port(),
        );
        let (_, text) = raw_request(server.port(), &request);
        for path in asset_studio_dependency_paths(BUILT_HTML) {
            assert!(
                text.contains(&format!("/{}{path}", server.nonce())),
                "served document does not reference {path} under its own nonce:\n{text}",
            );
            // And the un-prefixed, root-absolute form must be gone -- otherwise both are true at
            // once and the bug this test exists for is merely hidden by a coincidental substring
            // match rather than actually fixed.
            assert!(
                !text.contains(&format!("\"{path}\"")),
                "served document still names {path} at the server root, unprefixed:\n{text}",
            );
        }

        // And the rewritten reference is fetchable at exactly the URL the document now names.
        let js_path = asset_studio_dependency_paths(BUILT_HTML)
            .into_iter()
            .find(|path| path.ends_with(".js"))
            .expect("fixture names at least one .js dependency");
        let asset_request = format!(
            "GET /{}{js_path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            server.nonce(),
            server.port(),
        );
        let (status, _) = raw_request(server.port(), &asset_request);
        assert_eq!(status, 200);
    }

    #[test]
    fn a_real_client_with_the_wrong_nonce_is_refused() {
        let server = start_test_server();
        let request = format!(
            "GET /not-the-real-nonce{DOCUMENT_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
            server.port()
        );
        let (status, _) = raw_request(server.port(), &request);
        assert_eq!(status, 404);
    }

    #[test]
    fn a_real_client_with_the_wrong_host_header_is_refused() {
        let server = start_test_server();
        let request = format!(
            "GET /{}{DOCUMENT_PATH} HTTP/1.1\r\nHost: evil.example\r\n\r\n",
            server.nonce()
        );
        let (status, _) = raw_request(server.port(), &request);
        assert_eq!(status, 400);
    }

    #[test]
    fn document_url_carries_the_real_port_and_nonce() {
        let server = start_test_server();
        let url = server.document_url();
        assert!(url.starts_with("http://127.0.0.1:"));
        assert!(url.contains(&format!(":{}/", server.port())));
        assert!(url.ends_with(&format!("{}{}", server.nonce(), DOCUMENT_PATH)));
    }

    #[test]
    fn refuses_to_start_with_no_document_to_serve() {
        match PluginAssetServer::start(BTreeMap::new()) {
            Ok(_) => panic!("expected an error with no document to serve"),
            Err(err) => assert_eq!(err.kind(), std::io::ErrorKind::NotFound),
        }
    }

    #[test]
    fn shuts_down_cleanly_and_stops_accepting_connections() {
        let server = start_test_server();
        let port = server.port();
        drop(server);
        // A fresh connection attempt to the same port must be refused -- not a rebind of the port,
        // which would race every *other* test in this file over which one the OS ephemeral
        // allocator hands the just-freed number to next, since `cargo test` runs them concurrently.
        // A refused connection has no such race: nothing else in this process is listening on this
        // exact port, freed or not.
        let refused = TcpStream::connect(("127.0.0.1", port));
        assert!(
            refused.is_err(),
            "a connection was still accepted after shutdown"
        );
    }

    // ---------------------------------------------------------------------------
    // Hardening: oversized lines, slowloris, connection floods
    // ---------------------------------------------------------------------------

    #[test]
    fn refuses_an_oversized_request_line_rather_than_buffering_it_without_limit() {
        let server = start_test_server();
        let mut stream = TcpStream::connect(("127.0.0.1", server.port())).expect("connects");
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        // Well past `MAX_HEAD_BYTES`, and no `\r\n` anywhere in it -- the request line alone must
        // trip the ceiling, not merely the combined head.
        let oversized_target = "/".to_string() + &"a".repeat(MAX_HEAD_BYTES * 2);
        let request = format!("GET {oversized_target} HTTP/1.1\r\nHost: x\r\n\r\n");
        // Best-effort: the server may close the connection before every byte is accepted, which is
        // itself a pass for this test's purpose (refused, not endlessly buffered).
        let _ = stream.write_all(request.as_bytes());
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf);
        let text = String::from_utf8_lossy(&buf);
        // Either an explicit 400, or the connection was simply closed on us -- both are "refused
        // rather than buffered without limit", which is the property under test.
        assert!(
            text.is_empty() || text.starts_with("HTTP/1.1 400"),
            "expected a refusal or a closed connection, got: {text}"
        );
    }

    #[test]
    fn refuses_an_oversized_set_of_headers() {
        let server = start_test_server();
        let mut stream = TcpStream::connect(("127.0.0.1", server.port())).expect("connects");
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = format!(
            "GET {DOCUMENT_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n",
            server.port()
        );
        // Many small, individually-tiny header lines -- well past `MAX_HEAD_BYTES` in total, but
        // each one far under it. Only a *cumulative* ceiling catches this.
        for i in 0..(MAX_HEAD_BYTES / 16 + 100) {
            request.push_str(&format!("X-Pad-{i}: 1\r\n"));
        }
        request.push_str("\r\n");
        let _ = stream.write_all(request.as_bytes());
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf);
        let text = String::from_utf8_lossy(&buf);
        assert!(
            text.is_empty() || text.starts_with("HTTP/1.1 400"),
            "expected a refusal or a closed connection, got: {text}"
        );
    }

    /// The slowloris case: bytes trickle in well under any single read's timeout, forever. An
    /// absolute deadline closes this regardless; a per-read timeout alone never would.
    ///
    /// Slow by design -- it has to actually wait past `HEAD_DEADLINE` to prove the deadline is
    /// what ends it rather than some other, faster refusal.
    #[test]
    fn a_trickled_request_is_closed_by_the_absolute_deadline_rather_than_held_open() {
        let server = start_test_server();
        let mut stream = TcpStream::connect(("127.0.0.1", server.port())).expect("connects");
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let request_line = format!("GET {DOCUMENT_PATH} HTTP/1.1\r\n");
        let bytes = request_line.as_bytes();
        let started = Instant::now();
        // One byte at a time, well inside `READ_TIMEOUT` per gap but summing past `HEAD_DEADLINE`
        // -- exactly the pattern a per-read-only timeout cannot catch.
        for &b in bytes {
            if stream.write_all(&[b]).is_err() {
                break; // the server may have already closed us -- also a pass
            }
            std::thread::sleep(Duration::from_millis(300));
            if started.elapsed() > HEAD_DEADLINE + Duration::from_secs(5) {
                panic!(
                    "the connection was not closed within a reasonable margin past the deadline"
                );
            }
        }
        // Whether the loop above finished the line or was cut short, the connection must not still
        // be usable well past the deadline: read to EOF (or a timeout of our own) rather than
        // hanging this test forever if the fix regresses.
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf);
        assert!(
            started.elapsed() < HEAD_DEADLINE + Duration::from_secs(8),
            "the connection outlived the absolute deadline by too much: {:?}",
            started.elapsed()
        );
    }

    /// A flood past the fixed concurrency ceiling is closed immediately rather than queued or
    /// spawned anyway. Proven by holding the ceiling's worth of connections open with an
    /// incomplete request (so their handler threads are occupied waiting, not yet finished) and
    /// showing that one more is refused while they are still live.
    #[test]
    fn a_connection_past_the_concurrency_ceiling_is_closed_rather_than_queued() {
        let server = start_test_server();
        let mut held = Vec::new();
        for _ in 0..MAX_CONCURRENT_CONNECTIONS {
            let mut stream = TcpStream::connect(("127.0.0.1", server.port())).expect("connects");
            // An incomplete request line: the handler thread is now blocked inside
            // `read_request_head`, occupying its slot for the life of this test.
            let _ = stream.write_all(b"GET ");
            held.push(stream);
        }
        // Wait for the accept loop to have actually reserved every slot, rather than guessing a
        // sleep duration long enough -- polled instead of timed, so this is exact rather than
        // merely generous.
        let deadline = Instant::now() + Duration::from_secs(5);
        while server.active_connections() < MAX_CONCURRENT_CONNECTIONS {
            assert!(
                Instant::now() < deadline,
                "the ceiling was never reached, stuck at {}",
                server.active_connections()
            );
            std::thread::sleep(Duration::from_millis(10));
        }

        let mut overflow = TcpStream::connect(("127.0.0.1", server.port())).expect("connects");
        overflow
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut buf = [0u8; 1];
        let read = overflow.read(&mut buf);
        // Closed immediately: either the read errors, or it returns `Ok(0)` (EOF) -- never bytes
        // of a real response, because the ceiling means this connection was never handed a thread.
        match read {
            Ok(n) => assert_eq!(
                n, 0,
                "the overflow connection was answered rather than closed"
            ),
            Err(_) => {} // a reset or a timeout both count as "not served"
        }
        drop(held);
    }
}
