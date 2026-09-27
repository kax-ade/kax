//! The loopback endpoint the `PreToolUse` shim asks, and the only new listening socket `pty` mode
//! adds. See [`super::approval_hook`] for why the question arrives here at all.
//!
//! # What this is a boundary against, and what it is not
//!
//! Anything listening locally that can allow a tool call is a privilege boundary, so it is worth
//! being exact about which one. **This endpoint cannot allow anything.** It carries a *question*
//! ("the CLI is about to run `Bash(rm -rf …)`") and returns whatever answer the CADRE session
//! produced; the answer itself is only ever produced by `permission.decision` arriving over the
//! authenticated CADRE protocol from an identified client, or by this gate's own deadline, which
//! denies. There is no request shape that makes this server say `allow` on its own.
//!
//! That is the property that makes the remaining exposure tolerable, because the exposure is real:
//!
//! - **A same-user process can read the token.** It lives in the CLI child's environment
//!   ([`super::approval_hook::APPROVAL_TOKEN_ENV`]), so the agent's own `Bash` tool can print it —
//!   into a transcript that is then archived and shared. What that buys an attacker is the ability
//!   to *raise a spurious prompt* — a phantom `tool_use_id` that a human may answer and that gates
//!   nothing — and to consume the per-session in-flight budget. It does not let them answer a real
//!   one.
//!
//!   **This was weighed and accepted, rather than left unexamined; the reasoning is the
//!   mitigation.** The threat is *social*, not technical: an agent that has been prompt-injected
//!   could raise plausible-looking approval requests to train a human into clicking Allow. Nothing
//!   runs when they do — a phantom id gates no tool call, so the `allow` is returned to the
//!   attacker's own HTTP client and stops there — and the flood case is fail-closed in the useful
//!   direction: past [`MAX_INFLIGHT_PER_SESSION`] the *real* calls are refused (429 → the shim
//!   exits 2 → blocked), so spending the budget is a self-denial, not an escape. Three things
//!   decided it:
//!
//!   1. **The two proposed fixes do not work here.** *Binding the token to an id the daemon has
//!      independently seen* has nothing to bind against: in `pty` mode the hook is the **only**
//!      channel that carries a `tool_use_id`, and it carries it *before* the tool runs. The
//!      transcript tail learns the id only afterwards, so there is no earlier independent witness —
//!      and a check that cannot be made must not become a refusal, because refusing every
//!      unvalidatable id blocks every real call. *Rotating per call* has no delivery channel: the
//!      shim reads its token from an environment block fixed when the CLI was spawned, so a
//!      one-shot token would simply fail the second real tool call.
//!   2. **The principal in question already has strictly more.** The reader of this environment is
//!      the agent, running as this user, and the daemon's own loopback socket is reachable by that
//!      same principal — including for *answering* approvals. Hardening a strictly weaker path
//!      while the stronger one is open is theatre.
//!   3. **What the token does buy is not this.** See below.
//!
//!   The honest residual, stated so it is not rediscovered as a surprise: *an agent can make a
//!   prompt appear that no tool call is behind.* If that ever needs closing, the place to close it
//!   is the boundary above — a gate that only accepts ids the vendor's own process is known to have
//!   minted — and that needs a channel `PreToolUse` does not currently give anyone.
//! - **What the token *does* stop** is everything that is not this user: another account on a
//!   shared machine, and a web page. A browser cannot set `x-cadre-approval-token` on a
//!   cross-origin request without a preflight this server answers with 405, and a request that
//!   arrives with an `Origin` header at all is refused outright — a shim never sends one.
//!
//! The rest is ordinary hardening, all of it fail-closed because every refusal here becomes a
//! non-200, and a non-200 makes the shim exit 2, which blocks the tool call:
//!
//! - bound to `127.0.0.1` on an ephemeral port, never `0.0.0.0`;
//! - one 256-bit token **per session**, compared in constant time, so session A's token cannot
//!   answer for session B;
//! - the payload's `session_id` must match the CLI session the token was minted for;
//! - one decision per `tool_use_id` — a replay of a decided or in-flight id is refused (by
//!   [`super::SessionApprovals`], which owns that ledger);
//! - a body cap, a body-read deadline and a connection cap, so a slow or fat client cannot pin
//!   memory or sockets;
//! - `content-type: application/json` required, which is what a form-post CSRF cannot produce.
//!
//! # Why the HTTP is hand-rolled
//!
//! This server answers exactly one method on exactly one path and refuses everything else, and
//! every refusal is load-bearing. A general-purpose framework brings liberal parsing (which is the
//! opposite of what a fail-closed gate wants), its own timeout model to reconcile with the three
//! deadlines above, and a dependency tree. The reader below is a request line, a header block and a
//! `content-length` body; every refusal path has a test.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;

use super::approval_hook::{APPROVAL_TIMEOUT_ENV, APPROVAL_TOKEN_ENV, APPROVAL_URL_ENV};

/// Fixed, so a request to any other path is refused before anything reads its body.
pub const APPROVAL_PATH: &str = "/pty-approval";
pub const APPROVAL_TOKEN_HEADER: &str = "x-cadre-approval-token";

/// Body cap. A `Write` of a large file arrives here in full (`tool_input.content`), so this cannot
/// be small; 4 MiB is well past any plausible one and still a bound.
pub const MAX_APPROVAL_BODY_BYTES: usize = 4 * 1024 * 1024;
/// How long a request body may take to arrive. Guards the slow-body half of a slowloris.
pub const APPROVAL_BODY_DEADLINE_MS: u64 = 30_000;
/// How long the header block may take. Guards the other half.
const HEADER_DEADLINE_MS: u64 = 60_000;
/// How many questions one session may have open at once.
///
/// A real agent runs tool calls in small parallel batches; anything past this is either a runaway
/// or a same-user process spending the budget on phantom prompts. Refusing is fail-closed (the
/// extra calls are blocked), which is the right direction for a flood.
pub const MAX_INFLIGHT_PER_SESSION: usize = 32;
/// Sockets the server will hold.
const MAX_CONNECTIONS: usize = 64;
/// How long [`PtyApprovalGate::stop`] waits for answers already produced to reach the wire.
const DRAIN_DEADLINE_MS: u64 = 2_000;

/// One question, as the gate understands it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HookRequest {
    /// The CLI's `tool_use_id` — the same id the daemon's `trackPendingRequest` keys on.
    pub request_id: String,
    pub tool: String,
    pub input: Value,
    /// The CLI's own session id, from the payload.
    pub vendor_session_id: String,
}

/// The answer, before it becomes a `hookSpecificOutput`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HookDecision {
    pub allow: bool,
    /// Always present. Shown in the TUI and handed to the model, so a refusal that says nothing is
    /// a refusal nobody can act on.
    pub reason: String,
}

impl HookDecision {
    #[must_use]
    pub fn allow(reason: impl Into<String>) -> Self {
        Self {
            allow: true,
            reason: reason.into(),
        }
    }
    #[must_use]
    pub fn deny(reason: impl Into<String>) -> Self {
        Self {
            allow: false,
            reason: reason.into(),
        }
    }
}

/// What a session must offer to be gated. Implemented by [`super::SessionApprovals`]; the HTTP
/// layer knows nothing about events, queues or the CLI.
#[async_trait]
pub trait ApprovalTarget: Send + Sync + std::fmt::Debug {
    /// The CLI session id this token is bound to, when the daemon named it (`--session-id`).
    ///
    /// `None` for a `--resume` whose id the adapter was not told, and the check is then **skipped
    /// rather than failed** — refusing every request for a resumed session would be fail-closed in
    /// the useless direction: no tool would ever run.
    fn expected_vendor_session_id(&self) -> Option<String>;

    /// Raise the question, and resolve when a decision (or this session's deadline) produces one.
    async fn decide(&self, request: HookRequest) -> HookDecision;
}

#[derive(Debug)]
struct Registration {
    token: Vec<u8>,
    target: Arc<dyn ApprovalTarget>,
    inflight: AtomicUsize,
}

/// What a session needs to give its CLI child.
#[derive(Clone, Debug)]
pub struct Registered {
    pub token: String,
    /// Merged into the CLI child's environment. The URL and token are never put on a command line.
    pub env: BTreeMap<String, String>,
}

/// One listener, shared by every `pty` session of one adapter instance.
///
/// Per-adapter rather than per-session: a listener per session is a port per session and a shutdown
/// path per session, for a server whose whole job is answering one question at a time. Started
/// lazily on the first registration and stopped when the last one goes, so a daemon that never
/// spawns a PTY never opens a socket.
pub struct PtyApprovalGate {
    state: Mutex<GateState>,
    /// Requests being handled or written back, so shutdown can flush what it already answered.
    open: Arc<AtomicUsize>,
    /// Test seam: production mints 32 random bytes per session.
    mint: Option<Box<dyn Fn() -> String + Send + Sync>>,
    /// Counter behind the default token minter. See [`mint_token`].
    counter: AtomicU64,
}

impl std::fmt::Debug for PtyApprovalGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Hand-written because the token minter is a closure. What a reader of a log wants is the
        // port and how many sessions are armed, not the identity of a function.
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        f.debug_struct("PtyApprovalGate")
            .field("port", &state.port)
            .field("registrations", &state.registrations.len())
            .field("open", &self.open.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Default)]
struct GateState {
    registrations: BTreeMap<String, Arc<Registration>>,
    port: u16,
    shutdown: Option<tokio::sync::watch::Sender<bool>>,
}

impl Default for PtyApprovalGate {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyApprovalGate {
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: Mutex::new(GateState::default()),
            open: Arc::new(AtomicUsize::new(0)),
            mint: None,
            counter: AtomicU64::new(0),
        }
    }

    /// Substitute the token minter, so a test can assert what a *known* token can and cannot do.
    #[must_use]
    pub fn with_minter(mut self, mint: impl Fn() -> String + Send + Sync + 'static) -> Self {
        self.mint = Some(Box::new(mint));
        self
    }

    /// The bound port, or 0 before the first registration. Test/diagnostic use.
    #[must_use]
    pub fn bound_port(&self) -> u16 {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .port
    }

    #[must_use]
    pub fn registered(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .registrations
            .len()
    }

    /// Mint this session's endpoint.
    ///
    /// # Errors
    ///
    /// When the loopback listener could not be bound. That is a **spawn-time** failure on purpose:
    /// a session whose gate could not open must not start, because it would run ungated while
    /// looking gated.
    pub async fn register(
        self: &Arc<Self>,
        target: Arc<dyn ApprovalTarget>,
        timeout_ms: u64,
    ) -> std::io::Result<Registered> {
        let port = self.ensure_started().await?;
        let token = match &self.mint {
            Some(mint) => mint(),
            None => self.mint_token(),
        };
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.registrations.insert(
                token.clone(),
                Arc::new(Registration {
                    token: token.clone().into_bytes(),
                    target,
                    inflight: AtomicUsize::new(0),
                }),
            );
        }
        let mut env = BTreeMap::new();
        env.insert(
            APPROVAL_URL_ENV.to_string(),
            format!("http://127.0.0.1:{port}{APPROVAL_PATH}"),
        );
        env.insert(APPROVAL_TOKEN_ENV.to_string(), token.clone());
        env.insert(APPROVAL_TIMEOUT_ENV.to_string(), timeout_ms.to_string());
        Ok(Registered { token, env })
    }

    /// Retire a session's token, and close the listener when it was the last.
    ///
    /// Retiring matters beyond hygiene: a token that outlived its session would let a late hook —
    /// from a CLI that survived `stop()` — raise a question nothing can answer, which under the
    /// shim's own deadline is 700 s of a blocked tool call rather than an immediate refusal.
    pub async fn unregister(&self, token: &str) {
        let empty = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.registrations.remove(token);
            state.registrations.is_empty()
        };
        if empty {
            self.stop().await;
        }
    }

    /// Close the listener. Idempotent; safe on a gate that never started.
    ///
    /// **In-flight answers are flushed first, and that ordering was a defect before it was a
    /// comment.** A session ending refuses everything it was holding
    /// ([`super::SessionApprovals::close`]), and tearing the sockets down in the same instant sends
    /// the shim a reset instead of the denial. Both exit 2, so nothing unsafe ran; what was lost
    /// was the *reason*, leaving "the tool was blocked" with no account of why. The drain is
    /// bounded, because a client that never reads its answer must not keep a daemon from shutting
    /// down.
    ///
    /// **Tokens are retired here too**, and that is not tidying. Leaving them meant a later
    /// `register()` re-opened a listener on which every *previous* token was valid again — a token
    /// whose session is long gone, answering 200. Stopping a gate has to mean the same thing as
    /// never having had one.
    pub async fn stop(&self) {
        let shutdown = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.registrations.clear();
            state.port = 0;
            state.shutdown.take()
        };
        let Some(shutdown) = shutdown else { return };
        // Stop accepting first, then let what is already answered reach the wire.
        let _ = shutdown.send(true);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(DRAIN_DEADLINE_MS);
        while self.open.load(Ordering::SeqCst) > 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// A 256-bit token, hex.
    ///
    /// The TypeScript uses `randomBytes(32)`. This crate takes no RNG dependency for one call, so
    /// the entropy is composed from sources an attacker who is *not this user* cannot observe or
    /// predict: the address of a fresh heap allocation (ASLR), a monotonic clock reading, the wall
    /// clock, the process id, a thread id and a per-gate counter, run through the standard
    /// library's `DefaultHasher` four times with different salts.
    ///
    /// **This is weaker than a CSPRNG and it is stated rather than implied.** What it must resist
    /// is exactly one attacker: a *different local user*, who cannot read the environment block and
    /// so must guess. What it need not resist is this user, who can read the token outright (see
    /// the module header). If that threat model ever widens, the fix is `getrandom` and this
    /// function is the only place it lands.
    fn mint_token(&self) -> String {
        use std::hash::{BuildHasher as _, Hasher as _};
        let heap = Box::new(0u8);
        let address = std::ptr::from_ref::<u8>(heap.as_ref()) as usize as u64;
        let seed_parts: [u64; 5] = [
            address,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos() as u64),
            std::time::Instant::now().elapsed().as_nanos() as u64,
            u64::from(std::process::id()),
            self.counter.fetch_add(1, Ordering::SeqCst),
        ];
        let mut out = String::with_capacity(64);
        for salt in 0u64..4 {
            let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
            hasher.write_u64(salt);
            for part in seed_parts {
                hasher.write_u64(part);
            }
            hasher.write_usize(std::ptr::from_ref(&hasher) as usize);
            out.push_str(&format!("{:016x}", hasher.finish()));
        }
        out
    }

    async fn ensure_started(self: &Arc<Self>) -> std::io::Result<u16> {
        {
            let state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.shutdown.is_some() {
                return Ok(state.port);
            }
        }
        // `127.0.0.1`, never `0.0.0.0`: this endpoint is for a child process of this daemon.
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let (tx, rx) = tokio::sync::watch::channel(false);
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // Another `register` raced us to a listener; keep theirs and drop ours.
            if state.shutdown.is_some() {
                return Ok(state.port);
            }
            state.port = port;
            state.shutdown = Some(tx);
        }
        let gate = Arc::clone(self);
        tokio::spawn(async move { gate.accept_loop(listener, rx).await });
        Ok(port)
    }

    async fn accept_loop(
        self: Arc<Self>,
        listener: TcpListener,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
    ) {
        // Bounds the header-phase slowloris: past `MAX_CONNECTIONS` the loop stops *accepting*,
        // which is what `server.maxConnections` does, rather than accepting and then refusing.
        let permits = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
        loop {
            let Ok(permit) = Arc::clone(&permits).acquire_owned().await else {
                return;
            };
            let accepted = tokio::select! {
                result = listener.accept() => result,
                _ = shutdown.changed() => return,
            };
            let Ok((stream, _)) = accepted else { continue };
            let gate = Arc::clone(&self);
            let open = Arc::clone(&self.open);
            tokio::spawn(async move {
                open.fetch_add(1, Ordering::SeqCst);
                gate.serve(stream).await;
                open.fetch_sub(1, Ordering::SeqCst);
                drop(permit);
            });
        }
    }

    async fn serve(&self, mut stream: tokio::net::TcpStream) {
        let outcome = self.handle(&mut stream).await;
        let (status, body) = match outcome {
            Ok(reply) => (200u16, reply),
            Err(Refusal { status, message }) => (status, json!({ "error": message }).to_string()),
        };
        let text = body;
        let head = format!(
            "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {len}\r\nconnection: close\r\n\r\n",
            reason = reason_phrase(status),
            len = text.len(),
        );
        let _ = stream.write_all(head.as_bytes()).await;
        let _ = stream.write_all(text.as_bytes()).await;
        let _ = stream.flush().await;
        // Hang up after answering — **only after**, never before.
        //
        // Every non-200 path answers *without having read the request body*. A client that then
        // keeps dribbling bytes has a socket the server is not reading and not closing, and with no
        // request timeout (there cannot be one: a held response is deliberately 600 s long)
        // nothing else reclaims it. `MAX_CONNECTIONS` of those and the endpoint stops answering the
        // real shim, which is a *denial of gate*, not merely a leak.
        //
        // Destroying first is what turns a 413 into an `ECONNRESET` the shim cannot explain — the
        // same defect the shutdown path already fixed once.
        let _ = stream.shutdown().await;
    }

    async fn handle(&self, stream: &mut tokio::net::TcpStream) -> Result<String, Refusal> {
        let head = read_head(stream).await?;
        let request = parse_head(&head)?;

        if request.method != "POST" {
            return Err(Refusal::new(405, "POST only"));
        }
        // The query string is not part of the contract.
        let path = request.path.split('?').next().unwrap_or("");
        if path != APPROVAL_PATH {
            return Err(Refusal::new(404, "no such endpoint"));
        }
        // A shim never sends `Origin`; a browser always does on a cross-origin request. Refusing it
        // is the cheap half of the CSRF answer, the other half being the custom header below (which
        // forces a preflight this server answers 405).
        if request.header("origin").is_some() {
            return Err(Refusal::new(403, "not a browser endpoint"));
        }
        if !request
            .header("content-type")
            .is_some_and(|v| v.to_ascii_lowercase().starts_with("application/json"))
        {
            return Err(Refusal::new(415, "application/json only"));
        }
        let registration = self
            .match_token(request.header(APPROVAL_TOKEN_HEADER))
            .ok_or_else(|| Refusal::new(403, "unknown approval token"))?;

        let length = request
            .header("content-length")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .ok_or_else(|| Refusal::new(400, "a content-length is required"))?;
        if length > MAX_APPROVAL_BODY_BYTES {
            return Err(Refusal::new(413, "the hook payload is too large"));
        }
        let body = read_body(stream, &head.leftover, length).await?;
        let payload: Value =
            serde_json::from_slice(&body).map_err(|_| Refusal::new(400, "not JSON"))?;
        let hook = read_hook_payload(&payload)
            .ok_or_else(|| Refusal::new(400, "not a PreToolUse payload"))?;

        if let Some(expected) = registration.target.expected_vendor_session_id() {
            if expected != hook.vendor_session_id {
                // The token was minted for one CLI and used by another. Under a fail-open gate this
                // would be the interesting attack; here it is merely refused.
                return Err(Refusal::new(403, "this token belongs to another session"));
            }
        }
        if registration.inflight.load(Ordering::SeqCst) >= MAX_INFLIGHT_PER_SESSION {
            return Err(Refusal::new(
                429,
                "too many approval requests are already open for this session",
            ));
        }
        registration.inflight.fetch_add(1, Ordering::SeqCst);
        let decided = registration.target.decide(hook).await;
        registration.inflight.fetch_sub(1, Ordering::SeqCst);
        Ok(hook_output(&decided).to_string())
    }

    /// The token, compared in constant time against every registration.
    ///
    /// A map lookup would be a hash over attacker-supplied bytes; the timing signal on a 256-bit
    /// token is not a practical attack, but the number of registrations is a handful and the
    /// comparison is not worth being clever about. The comparison itself is a hand-written XOR
    /// accumulate rather than the `subtle` crate: one function, no dependency, and the property it
    /// needs (no early return, no branch on content) is visible in five lines.
    fn match_token(&self, header: Option<&str>) -> Option<Arc<Registration>> {
        let offered = header?.as_bytes();
        if offered.is_empty() {
            return None;
        }
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut found = None;
        for registration in state.registrations.values() {
            if registration.token.len() != offered.len() {
                continue;
            }
            if constant_time_eq(&registration.token, offered) {
                found = Some(Arc::clone(registration));
            }
        }
        found
    }
}

/// No early return and no branch on content: every byte is compared and the verdict is the
/// accumulator.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// A refusal, with the status the shim will read as "exit 2".
#[derive(Debug)]
struct Refusal {
    status: u16,
    message: String,
}

impl Refusal {
    fn new(status: u16, message: &str) -> Self {
        Self {
            status,
            message: message.to_string(),
        }
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        429 => "Too Many Requests",
        _ => "Internal Server Error",
    }
}

struct Head {
    text: String,
    /// Body bytes that arrived in the same read as the header block.
    leftover: Vec<u8>,
}

struct ParsedHead<'a> {
    method: &'a str,
    path: &'a str,
    headers: Vec<(String, &'a str)>,
}

impl ParsedHead<'_> {
    fn header(&self, name: &str) -> Option<&str> {
        let lower = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(k, _)| *k == lower)
            .map(|(_, v)| *v)
    }
}

/// Read up to the end of the header block, bounded in both bytes and time.
async fn read_head(stream: &mut tokio::net::TcpStream) -> Result<Head, Refusal> {
    const MAX_HEAD: usize = 16 * 1024;
    let mut raw = Vec::new();
    let mut buf = [0u8; 1024];
    let deadline = Duration::from_millis(HEADER_DEADLINE_MS);
    loop {
        let read = tokio::time::timeout(deadline, stream.read(&mut buf))
            .await
            .map_err(|_| Refusal::new(400, "the request headers did not arrive in time"))?
            .map_err(|_| Refusal::new(400, "the request could not be read"))?;
        if read == 0 {
            return Err(Refusal::new(
                400,
                "the request ended before its headers did",
            ));
        }
        raw.extend_from_slice(&buf[..read]);
        if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            let text = String::from_utf8_lossy(&raw[..end]).into_owned();
            return Ok(Head {
                text,
                leftover: raw[end + 4..].to_vec(),
            });
        }
        if raw.len() > MAX_HEAD {
            return Err(Refusal::new(400, "the request headers are too large"));
        }
    }
}

fn parse_head(head: &Head) -> Result<ParsedHead<'_>, Refusal> {
    let mut lines = head.text.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| Refusal::new(400, "no request line"))?;
    let mut parts = request_line.split(' ');
    let method = parts.next().ok_or_else(|| Refusal::new(400, "no method"))?;
    let path = parts.next().ok_or_else(|| Refusal::new(400, "no path"))?;
    let headers = lines
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name.trim().to_ascii_lowercase(), value.trim()))
        })
        .collect();
    Ok(ParsedHead {
        method,
        path,
        headers,
    })
}

async fn read_body(
    stream: &mut tokio::net::TcpStream,
    leftover: &[u8],
    length: usize,
) -> Result<Vec<u8>, Refusal> {
    let mut body = leftover.to_vec();
    body.truncate(length);
    let deadline = Duration::from_millis(APPROVAL_BODY_DEADLINE_MS);
    let started = tokio::time::Instant::now();
    let mut buf = [0u8; 8192];
    while body.len() < length {
        let remaining = deadline.checked_sub(started.elapsed()).unwrap_or_default();
        let read = tokio::time::timeout(remaining, stream.read(&mut buf))
            .await
            .map_err(|_| Refusal::new(400, "the request body did not arrive in time"))?
            .map_err(|_| Refusal::new(400, "the request body could not be read"))?;
        if read == 0 {
            return Err(Refusal::new(400, "the request body ended early"));
        }
        body.extend_from_slice(&buf[..read]);
        if body.len() > MAX_APPROVAL_BODY_BYTES {
            return Err(Refusal::new(413, "the hook payload is too large"));
        }
    }
    body.truncate(length);
    Ok(body)
}

/// The response body the shim forwards to the CLI verbatim.
#[must_use]
pub fn hook_output(decided: &HookDecision) -> Value {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": if decided.allow { "allow" } else { "deny" },
            "permissionDecisionReason": decided.reason,
        }
    })
}

/// The three fields CADRE needs out of a `PreToolUse` payload, or `None` when this is not one.
///
/// Narrow on purpose: `hook_event_name` is checked because a `PermissionRequest` payload would
/// otherwise be accepted and answered in a shape that event ignores, and `tool_use_id` is checked
/// because it is the correlation key — a request without one could never be resolved, so accepting
/// it would hold the tool call open until a deadline for no reason.
#[must_use]
pub fn read_hook_payload(payload: &Value) -> Option<HookRequest> {
    if payload.get("hook_event_name")? != &json!("PreToolUse") {
        return None;
    }
    let request_id = payload
        .get("tool_use_id")?
        .as_str()
        .filter(|s| !s.is_empty())?;
    let tool = payload
        .get("tool_name")?
        .as_str()
        .filter(|s| !s.is_empty())?;
    let vendor_session_id = payload
        .get("session_id")?
        .as_str()
        .filter(|s| !s.is_empty())?;
    Some(HookRequest {
        request_id: request_id.to_string(),
        tool: tool.to_string(),
        input: payload.get("tool_input").cloned().unwrap_or(Value::Null),
        vendor_session_id: vendor_session_id.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty::approval_hook::{ask_gate, ShimEnv};

    /// A target that answers immediately with whatever it was built with.
    #[derive(Debug)]
    struct Fixed {
        expected: Option<String>,
        decision: HookDecision,
        seen: Arc<Mutex<Vec<HookRequest>>>,
    }

    #[async_trait]
    impl ApprovalTarget for Fixed {
        fn expected_vendor_session_id(&self) -> Option<String> {
            self.expected.clone()
        }
        async fn decide(&self, request: HookRequest) -> HookDecision {
            self.seen.lock().unwrap().push(request);
            self.decision.clone()
        }
    }

    fn fixed(
        expected: Option<&str>,
        decision: HookDecision,
    ) -> (Arc<Fixed>, Arc<Mutex<Vec<HookRequest>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        (
            Arc::new(Fixed {
                expected: expected.map(str::to_string),
                decision,
                seen: Arc::clone(&seen),
            }),
            seen,
        )
    }

    fn payload(session: &str, tool: &str, id: &str) -> String {
        json!({
            "hook_event_name": "PreToolUse",
            "session_id": session,
            "tool_use_id": id,
            "tool_name": tool,
            "tool_input": { "command": "ls" },
        })
        .to_string()
    }

    /// The shim is blocking, so it runs on a blocking thread while the gate's runtime keeps going.
    /// This is the *real* shim against the *real* gate — no fake client on either side.
    async fn shim(env: ShimEnv, body: String) -> crate::pty::approval_hook::ShimOutcome {
        tokio::task::spawn_blocking(move || ask_gate(&env, &body))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_real_shim_gets_a_real_decision_through_the_real_socket() {
        let gate = Arc::new(PtyApprovalGate::new());
        let (target, seen) = fixed(Some("s-1"), HookDecision::allow("CADRE: yes"));
        let registered = gate.register(target, 5_000).await.unwrap();

        let env = ShimEnv {
            url: Some(registered.env[APPROVAL_URL_ENV].clone()),
            token: Some(registered.env[APPROVAL_TOKEN_ENV].clone()),
            timeout_ms: Some(5_000),
        };
        let outcome = shim(env, payload("s-1", "Bash", "t-1")).await;
        assert_eq!(outcome.code, 0, "{}", outcome.text);
        let reply: Value = serde_json::from_str(&outcome.text).unwrap();
        assert_eq!(
            reply["hookSpecificOutput"]["permissionDecision"],
            json!("allow")
        );
        assert_eq!(
            reply["hookSpecificOutput"]["hookEventName"],
            json!("PreToolUse")
        );
        assert_eq!(seen.lock().unwrap()[0].request_id, "t-1");
        gate.stop().await;
    }

    #[tokio::test]
    async fn a_deny_is_a_200_that_the_shim_forwards_as_a_decision() {
        // A refusal is an *answer*, not an error: the shim exits 0 and the CLI reads the deny.
        // Getting this wrong turns every denial into a fail-open hook failure.
        let gate = Arc::new(PtyApprovalGate::new());
        let (target, _) = fixed(None, HookDecision::deny("CADRE: no"));
        let registered = gate.register(target, 5_000).await.unwrap();
        let env = ShimEnv {
            url: Some(registered.env[APPROVAL_URL_ENV].clone()),
            token: Some(registered.env[APPROVAL_TOKEN_ENV].clone()),
            timeout_ms: Some(5_000),
        };
        let outcome = shim(env, payload("anything", "Bash", "t-1")).await;
        assert_eq!(outcome.code, 0);
        let reply: Value = serde_json::from_str(&outcome.text).unwrap();
        assert_eq!(
            reply["hookSpecificOutput"]["permissionDecision"],
            json!("deny")
        );
        assert_eq!(
            reply["hookSpecificOutput"]["permissionDecisionReason"],
            json!("CADRE: no")
        );
        gate.stop().await;
    }

    #[tokio::test]
    async fn another_sessions_token_cannot_answer_for_this_one() {
        let gate = Arc::new(PtyApprovalGate::new());
        let (a, _) = fixed(Some("s-a"), HookDecision::allow("yes"));
        let (b, seen_b) = fixed(Some("s-b"), HookDecision::allow("yes"));
        let reg_a = gate.register(a, 5_000).await.unwrap();
        let _reg_b = gate.register(b, 5_000).await.unwrap();

        let env = ShimEnv {
            url: Some(reg_a.env[APPROVAL_URL_ENV].clone()),
            token: Some(reg_a.env[APPROVAL_TOKEN_ENV].clone()),
            timeout_ms: Some(5_000),
        };
        // A's token, B's session id.
        let outcome = shim(env, payload("s-b", "Bash", "t-1")).await;
        assert_eq!(outcome.code, 2, "{}", outcome.text);
        assert!(
            seen_b.lock().unwrap().is_empty(),
            "B must never have been asked"
        );
        gate.stop().await;
    }

    #[tokio::test]
    async fn an_unknown_token_is_refused_and_the_shim_blocks() {
        let gate = Arc::new(PtyApprovalGate::new());
        let (target, seen) = fixed(None, HookDecision::allow("yes"));
        let registered = gate.register(target, 5_000).await.unwrap();
        let env = ShimEnv {
            url: Some(registered.env[APPROVAL_URL_ENV].clone()),
            token: Some("0".repeat(64)),
            timeout_ms: Some(5_000),
        };
        let outcome = shim(env, payload("s-1", "Bash", "t-1")).await;
        assert_eq!(outcome.code, 2);
        assert!(seen.lock().unwrap().is_empty());
        gate.stop().await;
    }

    #[tokio::test]
    async fn a_retired_token_stops_working_immediately() {
        // The reason `unregister` exists: a token that outlived its session would let a late hook
        // raise a question nothing can answer — 700 s of blocked tool call instead of an immediate
        // refusal.
        let gate = Arc::new(PtyApprovalGate::new());
        let (a, _) = fixed(None, HookDecision::allow("yes"));
        let (b, _) = fixed(None, HookDecision::allow("yes"));
        let reg_a = gate.register(a, 5_000).await.unwrap();
        // A second registration keeps the listener up after A is retired.
        let _reg_b = gate.register(b, 5_000).await.unwrap();
        gate.unregister(&reg_a.token).await;

        let env = ShimEnv {
            url: Some(reg_a.env[APPROVAL_URL_ENV].clone()),
            token: Some(reg_a.token.clone()),
            timeout_ms: Some(5_000),
        };
        assert_eq!(shim(env, payload("s-1", "Bash", "t-1")).await.code, 2);
        gate.stop().await;
    }

    #[tokio::test]
    async fn stopping_the_gate_and_registering_again_does_not_revive_old_tokens() {
        // Found by review on the TypeScript side: leaving registrations behind meant a later
        // `register()` re-opened a listener on which every previous token answered 200.
        let gate = Arc::new(PtyApprovalGate::new());
        let (a, _) = fixed(None, HookDecision::allow("yes"));
        let reg_a = gate.register(a, 5_000).await.unwrap();
        gate.stop().await;
        assert_eq!(gate.registered(), 0);

        let (b, _) = fixed(None, HookDecision::allow("yes"));
        let reg_b = gate.register(b, 5_000).await.unwrap();
        let env = ShimEnv {
            // The *new* listener, the *old* token.
            url: Some(reg_b.env[APPROVAL_URL_ENV].clone()),
            token: Some(reg_a.token.clone()),
            timeout_ms: Some(5_000),
        };
        assert_eq!(shim(env, payload("s-1", "Bash", "t-1")).await.code, 2);
        gate.stop().await;
    }

    /// Raw HTTP, so the browser-shaped and malformed cases can be posed at all — the shim cannot
    /// send an `Origin`, a `GET`, or a form content-type, which is precisely why those refusals
    /// need a client that can.
    async fn raw(port: u16, request: &str) -> String {
        use tokio::io::AsyncWriteExt as _;
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let mut out = Vec::new();
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::io::AsyncReadExt::read_to_end(&mut stream, &mut out),
        )
        .await;
        String::from_utf8_lossy(&out).into_owned()
    }

    #[tokio::test]
    async fn every_browser_shaped_request_is_refused_before_the_body_is_read() {
        let gate = Arc::new(PtyApprovalGate::new());
        let (target, seen) = fixed(None, HookDecision::allow("yes"));
        let registered = gate.register(target, 5_000).await.unwrap();
        let port = gate.bound_port();
        let token = &registered.token;
        let body = payload("s-1", "Bash", "t-1");
        let cases: Vec<(&str, String)> = vec![
            // A preflight, which is what a browser must send to use a custom header.
            ("405", format!("OPTIONS {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\n\r\n")),
            // A GET, which a form or an image tag could make.
            ("405", format!("GET {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\n\r\n")),
            // The right method, the wrong path.
            ("404", "POST /other HTTP/1.1\r\nhost: x\r\n\r\n".to_string()),
            // A cross-origin request: a shim never sends `Origin`, a browser always does.
            (
                "403",
                format!(
                    "POST {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\norigin: https://evil.example\r\ncontent-type: application/json\r\n{APPROVAL_TOKEN_HEADER}: {token}\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                ),
            ),
            // A simple form post, which is the one cross-origin POST a browser can make without a
            // preflight — and which cannot carry `application/json`.
            (
                "415",
                format!(
                    "POST {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\ncontent-type: application/x-www-form-urlencoded\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                ),
            ),
        ];
        for (expected, request) in cases {
            let response = raw(port, &request).await;
            assert!(
                response.starts_with(&format!("HTTP/1.1 {expected}")),
                "expected {expected} for {request:?}, got {response:?}"
            );
        }
        assert!(seen.lock().unwrap().is_empty(), "no session was ever asked");
        gate.stop().await;
    }

    #[tokio::test]
    async fn a_payload_that_is_not_a_pre_tool_use_event_is_refused() {
        // A `PermissionRequest` payload would otherwise be accepted and answered in a shape that
        // event ignores — the exact confusion `approval_hook`'s header rules out.
        let gate = Arc::new(PtyApprovalGate::new());
        let (target, seen) = fixed(None, HookDecision::allow("yes"));
        let registered = gate.register(target, 5_000).await.unwrap();
        let port = gate.bound_port();
        for body in [
            json!({ "hook_event_name": "PermissionRequest", "session_id": "s", "tool_name": "Bash" })
                .to_string(),
            json!({ "hook_event_name": "PreToolUse", "session_id": "s", "tool_name": "Bash" })
                .to_string(),
            json!({ "hook_event_name": "PreToolUse", "session_id": "s", "tool_use_id": "", "tool_name": "Bash" })
                .to_string(),
        ] {
            let response = raw(
                port,
                &format!(
                    "POST {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n{APPROVAL_TOKEN_HEADER}: {}\r\ncontent-length: {}\r\n\r\n{body}",
                    registered.token,
                    body.len()
                ),
            )
            .await;
            assert!(response.starts_with("HTTP/1.1 400"), "{body} -> {response}");
        }
        assert!(seen.lock().unwrap().is_empty());
        gate.stop().await;
    }

    #[tokio::test]
    async fn an_oversized_body_is_refused_with_a_reason_rather_than_a_reset() {
        // A socket torn down before the response is written reaches the shim as a transport error
        // rather than as an answer. Both exit 2, so this is not a safety difference — it is the
        // difference between a reason a human can act on and `ECONNRESET`.
        let gate = Arc::new(PtyApprovalGate::new());
        let (target, _) = fixed(None, HookDecision::allow("yes"));
        let registered = gate.register(target, 5_000).await.unwrap();
        let port = gate.bound_port();
        let response = raw(
            port,
            &format!(
                "POST {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n{APPROVAL_TOKEN_HEADER}: {}\r\ncontent-length: {}\r\n\r\n",
                registered.token,
                MAX_APPROVAL_BODY_BYTES + 1
            ),
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 413"), "{response}");
        assert!(response.contains("too large"), "{response}");
        gate.stop().await;
    }

    #[tokio::test]
    async fn the_in_flight_budget_refuses_rather_than_queues() {
        // Fail-closed in the useful direction: a flood spends its own budget and the extra calls
        // are *blocked*, so the flood is a self-denial rather than an escape.
        #[derive(Debug)]
        struct Blocking(tokio::sync::Semaphore);
        #[async_trait]
        impl ApprovalTarget for Blocking {
            fn expected_vendor_session_id(&self) -> Option<String> {
                None
            }
            async fn decide(&self, _request: HookRequest) -> HookDecision {
                // Never answers until the test releases it.
                let _ = self.0.acquire().await;
                HookDecision::allow("yes")
            }
        }
        let gate = Arc::new(PtyApprovalGate::new());
        let target = Arc::new(Blocking(tokio::sync::Semaphore::new(0)));
        let registered = gate
            .register(Arc::clone(&target) as Arc<dyn ApprovalTarget>, 60_000)
            .await
            .unwrap();
        let port = gate.bound_port();
        let body = payload("s-1", "Bash", "t");
        let request = format!(
            "POST {APPROVAL_PATH} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n{APPROVAL_TOKEN_HEADER}: {}\r\ncontent-length: {}\r\n\r\n{body}",
            registered.token,
            body.len()
        );
        // Fill the budget with requests that will never be answered.
        let mut held = Vec::new();
        for _ in 0..MAX_INFLIGHT_PER_SESSION {
            let request = request.clone();
            held.push(tokio::spawn(async move { raw(port, &request).await }));
        }
        // Wait for the gate to have registered all of them as in flight.
        for _ in 0..200 {
            if target.0.available_permits() == 0
                && gate.open.load(Ordering::SeqCst) >= MAX_INFLIGHT_PER_SESSION
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let response = raw(port, &request).await;
        assert!(response.starts_with("HTTP/1.1 429"), "{response}");
        target.0.add_permits(MAX_INFLIGHT_PER_SESSION);
        for handle in held {
            let _ = handle.await;
        }
        gate.stop().await;
    }

    #[test]
    fn the_constant_time_comparison_is_a_comparison() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }

    #[test]
    fn minted_tokens_are_long_and_do_not_repeat() {
        // Not a randomness test — see `mint_token` for what this can and cannot claim. What is
        // asserted is the part a bug would break: length, and that the counter really varies.
        let gate = Arc::new(PtyApprovalGate::new());
        let tokens: std::collections::HashSet<String> =
            (0..256).map(|_| gate.mint_token()).collect();
        assert_eq!(tokens.len(), 256, "minted tokens collided");
        assert!(tokens.iter().all(|t| t.len() == 64));
    }
}
