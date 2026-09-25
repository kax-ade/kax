//! The workspace's **one** TLS configuration: which certificates are trusted, and what is
//! refused rather than downgraded.
//!
//! This module lives in `cadre-transport` and not in `cadre-relay-client` — the crate that
//! actually needs `wss://` — for the reason `cadre-archive/src/http.rs` already gives about
//! bringing a second HTTP client: two TLS backends in one process means "two connection pools,
//! two TLS backends and two sets of proxy/CA settings that can disagree". `cadre-relay-client`
//! already depends on this crate (for the 4426 constant), `cadred`'s `PlainHttpTransport` can
//! reach it, and `cadre-webrtc` sits above both. One trust policy, configured once.
//!
//! # The backend: rustls + ring, and why not native-tls
//!
//! **Measured, not assumed:** `rustls 0.23` and `ring` are *already* in this workspace's lock.
//! `webrtc 0.17`'s `dtls 0.17.2` lists both (`crates/Cargo.lock`, the `dtls` package's dependency
//! block), so any binary that links `cadre-webrtc` — which is the daemon, the whole point of the
//! port — carries rustls whether or not the WebSocket client uses it. Choosing rustls therefore
//! introduces **no second crypto-provider family** into the workspace; choosing `native-tls` would
//! add `schannel` on Windows, `Security.framework` on macOS and **OpenSSL** on Linux *beside* the
//! rustls that is there anyway, giving one process two TLS stacks with two trust configurations.
//!
//! That is a claim about the dependency graph, not about linked bytes. These two crates did not
//! previously *link* rustls, and the measurement below says what linking it costs a binary that
//! dials: +1.38 MiB. Version reuse is not the same as free.
//!
//! The other half of the trade, stated honestly, is what native-tls would have bought:
//!
//! | | rustls (chosen) | native-tls (rejected) |
//! |---|---|---|
//! | Linux build | no C toolchain, no OpenSSL dev headers | OpenSSL, or a vendored copy |
//! | single static binary | yes — the stated goal of this port | musl + OpenSSL is the classic build failure |
//! | platform trust store | via `rustls-native-certs`, read once into a `RootCertStore` | native, live |
//! | corporate MITM root | works — `rustls-native-certs` reads the same store schannel does | works |
//! | Windows CryptoAPI extras (CTL auto-update, revocation via OS) | **no** | yes |
//! | crypto provider | `ring`, already in the tree | OS |
//!
//! The one real loss is the last-but-one row: schannel will fetch a missing intermediate or a
//! freshly published root from Windows Update mid-handshake, and `rustls-native-certs` sees only
//! what is in the store at the moment it is read. A relay whose CA was added to Windows *after*
//! this process started is a case native-tls would have survived and this does not. That is
//! judged the smaller cost than shipping two TLS stacks, and the failure is at least loud: an
//! unknown-issuer refusal names the certificate.
//!
//! # What it cost, measured
//!
//! Numbers from this machine (`rustc 1.96.0`, Windows, the workspace's release profile: `lto`,
//! `codegen-units = 1`, `strip`), taken by building the identical source with and without this
//! module:
//!
//! - **+8 packages in `Cargo.lock`**: `rustls-native-certs`, `schannel`, `tokio-rustls`,
//!   `webpki-roots`, plus `core-foundation`, `security-framework(-sys)` and `openssl-probe`, which
//!   are `cfg`'d out on Windows. `rustls`, `ring`, `rustls-webpki`, `rustls-pki-types`, `zeroize`
//!   and `subtle` were **already** in the lock via `dtls`/`cadre-crypto`, which is the measurement
//!   the backend choice rests on.
//! - **+1.38 MiB** on a stripped release binary that actually dials
//!   (972,288 -> 2,420,224 bytes). Most of that is `ring` + `rustls`, so the *daemon* — which
//!   links `cadre-webrtc` and therefore `dtls` — pays much of it already.
//! - **0 bytes** on a release binary that links this crate but never dials
//!   (`emit_rust_frames.exe`, 194,560 both ways). LTO strips the whole path, so the cost is paid
//!   by the binaries that use it and by nobody else.
//! - **+3 s** on a clean release build of `cadre-relay-client` (30.5 s -> 33.5 s), and +13 crates
//!   in that crate's own dependency graph (61 -> 74) — of which only the four Windows-relevant
//!   ones above are new to the *workspace*.
//!
//! `ring` rather than `aws-lc-rs` (rustls 0.23's default) for the same "already in the tree"
//! reason, plus one more: `aws-lc-rs` builds C and assembly and wants `cmake`/NASM on Windows,
//! which is a toolchain requirement this workspace does not otherwise have. The provider is
//! passed **explicitly** to every builder here rather than relying on rustls's process-wide
//! default, because that default is ambiguous — and *panics* — the moment any crate in the graph
//! turns on `aws-lc-rs` as well. An explicit provider makes that a non-event.
//!
//! # Trust anchors: platform store first, bundled Mozilla roots as the floor
//!
//! [`TrustAnchors::Platform`] is the default, and the deciding case is the corporate TLS-inspecting
//! proxy. A developer behind Zscaler/Netskope/a corporate firewall has that proxy's root in the OS
//! store and nowhere else; a client built on `webpki-roots` alone refuses **every** connection for
//! them, with an unknown-issuer error that reads like a CADRE bug. Bundled roots are the more
//! reproducible choice and the wrong default for a tool that runs on developer laptops.
//!
//! The bundled Mozilla set is kept as a *floor*, but a **narrow** one — see [`platform_fallback`]
//! for the rule and the three cases it separates. It applies only when the machine's store is
//! genuinely absent (a scratch container with no `ca-certificates` package, which is exactly the
//! single-static-binary deployment this port exists for). It does **not** apply when the store
//! exists and nothing in it parsed, and it does **not** apply when `SSL_CERT_FILE`/`SSL_CERT_DIR`
//! named a store: in both of those the machine has a trust configuration, and substituting ~150
//! public CAs for it would *widen* trust past what the operator set. Those refuse, naming the
//! cause. The first version of this module fell back unconditionally, and an independent review
//! was right that an operator with a deliberately restricted store would silently have got the
//! whole Mozilla program instead.
//!
//! Where the floor does apply it is not a downgrade: verification stays on and the anchors are a
//! well-known public root program, and the only thing lost is a private root the platform store
//! did not have either. It can still mislead — a relay behind a corporate CA then fails with an
//! unknown-issuer error that looks like the relay's fault — so the reason is recorded in
//! [`TrustDecision::fallback_reason`], surfaced by [`TrustDecision::refusal_note`], and appended by
//! both clients to the TLS failure they report.
//!
//! # What is refused rather than downgraded
//!
//! - a URL scheme that is not `ws://` or `wss://` ([`TlsError::UnsupportedScheme`]) — including
//!   `https://`, which is a real mistake to make against a WebSocket client and produced
//!   `UnsupportedUrlScheme` with no hint before;
//! - a configured HTTP/HTTPS/SOCKS proxy ([`TlsError::ProxyUnsupported`]). `tokio-tungstenite`
//!   has **no** proxy support: it dials the origin with `TcpStream::connect` and never looks at
//!   `HTTPS_PROXY`. Ignoring an operator's proxy silently is the same class of bug as downgrading
//!   `wss://` to `ws://` — it works on the networks where the direct route happens to be open and
//!   produces an unexplained hang everywhere else. Loopback is exempt (no proxy has ever been
//!   meant for `127.0.0.1`), and `NO_PROXY` is honoured, so the local transport and every live
//!   test are unaffected;
//! - a trust configuration with no anchors at all ([`TlsError::NoTrustAnchors`]).
//!
//! # What `cadred/src/http.rs` needs from this module
//!
//! That file (not this crate's, and not changed here) refuses `https://` at request time and its
//! comment says why: "nothing in this workspace speaks TLS today … When TLS is added to the relay
//! client, this is one `tokio-rustls` connector away from following it, and the refusal below is
//! the marker for where." That is now true, and the connector is here. What it needs:
//!
//! 1. `let decision = tls_policy.resolve()?;` once, kept beside the transport — **not** per
//!    request, since it reads the platform store.
//! 2. `tokio_rustls::TlsConnector::from(decision.config())`, then `.connect(server_name, tcp)`
//!    around the `TcpStream` it already opens. `server_name` is
//!    `rustls_pki_types::ServerName::try_from(host)`; a failure there is a refusal, not a
//!    fallback.
//! 3. Its `parse()` should keep refusing anything that is not `http://`/`https://`, and should
//!    gain the proxy check: [`refuse_unreachable_url`] is WebSocket-scheme-shaped, so it wants a
//!    sibling that takes `http`/`https`, or the scheme mapped before the call. The relay uplink and
//!    the archive both run on machines behind corporate proxies, and silently dialling past one is
//!    the same defect there as here.
//! 4. Its `MAX_RESPONSE_BYTES`/`Connection: close` framing is unaffected: TLS wraps the stream and
//!    "the body is everything up to EOF" still holds, because `close_notify` ends the TLS stream.
//!
//! It should **not** grow its own `TlsPolicy` type, its own root loading, or a second
//! `rustls::ClientConfig` builder. That is the whole reason this module is in `cadre-transport`.
//!
//! There is deliberately **no** "accept any certificate" mode. The escape hatch for a self-signed
//! development relay is [`TlsPolicy::trusting_additional_root_pem`], which *adds* an anchor and
//! leaves verification fully on. Its cost is stated on the method: the supplied certificate can
//! impersonate **every** host this process connects to, not just the dev relay, for the life of the
//! process. A `danger_accept_invalid_certs` flag was considered and rejected — it is one
//! environment variable away from production, it makes the failure mode silent instead of loud,
//! and every case it would serve is served by pinning the actual certificate.

use std::sync::Arc;

use rustls::{ClientConfig, RootCertStore};
use rustls_pki_types::CertificateDer;

/// The reason a TLS or scheme configuration was refused.
///
/// `Clone`/`PartialEq` because callers embed it in their own connect errors, which are compared in
/// tests. rustls's own error types are neither, so the detail is carried as a string.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum TlsError {
    /// The URL is not a WebSocket URL. `https://` earns a pointed message because it is the
    /// mistake people actually make.
    #[error("{url} is not a WebSocket URL: this client speaks ws:// and wss://{hint}")]
    UnsupportedScheme {
        /// The URL as given.
        url: String,
        /// A correction when one is obvious, e.g. `https://` -> `wss://`.
        hint: String,
    },
    /// A proxy is configured for this host and nothing here can use it. See the module docs: the
    /// alternative is connecting direct and pretending the proxy was not there.
    #[error(
        "{host} must be reached through the proxy in {variable} ({proxy}), and this build has no \
         proxy support: tokio-tungstenite dials the origin directly. Unset {variable}, or add \
         {host} to NO_PROXY if the direct route is intended."
    )]
    ProxyUnsupported {
        /// The host that would have been proxied.
        host: String,
        /// The environment variable that asked for it.
        variable: String,
        /// Its value, so an operator can see *which* proxy.
        proxy: String,
    },
    /// Neither the platform store nor the bundled set produced a usable anchor. Connecting anyway
    /// would mean disabling verification.
    #[error(
        "no usable TLS trust anchors: {detail}. Certificate verification cannot be satisfied and \
         this build will not connect without it."
    )]
    NoTrustAnchors {
        /// What was tried and what went wrong.
        detail: String,
    },
    /// An explicitly supplied root did not parse, or is not a certificate.
    #[error("the additional TLS root supplied by this process could not be read: {detail}")]
    BadAdditionalRoot {
        /// The parse failure.
        detail: String,
    },
    /// rustls refused the configuration itself (a provider without the requested TLS versions,
    /// say). Distinct from the above because it is a build problem, not an operator's.
    #[error("the TLS client configuration was rejected by rustls: {detail}")]
    Configuration {
        /// rustls's message.
        detail: String,
    },
}

/// Where the roots that verify a relay's certificate come from.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub enum TrustAnchors {
    /// The operating system's trust store, falling back to the bundled Mozilla root program only
    /// when the store yields nothing. The default; see the module docs for why the corporate-proxy
    /// case decides it.
    #[default]
    Platform,
    /// The bundled Mozilla root program only, ignoring the platform store.
    ///
    /// For a deployment that wants a byte-identical trust decision on every machine — a CI runner,
    /// a container — and is willing to be blind to a corporate MITM root to get it.
    BundledMozillaRoots,
}

/// How this process decides a server's certificate is genuine.
///
/// The default is [`TrustAnchors::Platform`] with no additional roots, which is full verification
/// against the machine's own trust store. There is no constructor that turns verification off.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TlsPolicy {
    anchors: TrustAnchors,
    /// DER certificates trusted **in addition** to the anchors above. Empty in every configuration
    /// that has not deliberately called [`Self::trusting_additional_root_pem`].
    additional_roots: Vec<CertificateDer<'static>>,
}

impl TlsPolicy {
    /// The platform trust store, with the bundled Mozilla roots as a floor. Same as
    /// [`Default::default`]; spelled out for call sites that want the choice visible.
    #[must_use]
    pub fn platform() -> Self {
        Self {
            anchors: TrustAnchors::Platform,
            additional_roots: Vec::new(),
        }
    }

    /// The bundled Mozilla root program only. See [`TrustAnchors::BundledMozillaRoots`].
    #[must_use]
    pub fn bundled_roots_only() -> Self {
        Self {
            anchors: TrustAnchors::BundledMozillaRoots,
            additional_roots: Vec::new(),
        }
    }

    /// Trust `pem` **as well as** the configured anchors. The escape hatch for a self-signed
    /// development relay, and the only one there is.
    ///
    /// # What this costs, stated because it is not obvious
    ///
    /// A root certificate is not scoped to a host. Adding one means that whoever holds its private
    /// key can present a certificate for **any** name this process connects to — the production
    /// relay, an archive endpoint, anything — and it will verify. The dev CA generated on a laptop
    /// is usually fine; a CA fetched from a shared location and trusted process-wide is a standing
    /// man-in-the-middle capability.
    ///
    /// Verification itself stays **on**: this adds an anchor, it does not disable the check. A
    /// certificate signed by nothing in the resulting set is still refused. That is the entire
    /// reason this is the escape hatch and `danger_accept_invalid_certs` is not one — the failure
    /// mode of a wrong PEM here is a refusal that names the certificate, not a connection that
    /// quietly trusts anybody.
    ///
    /// It cannot be reached by accident: no environment variable and no boolean enables it, a
    /// caller has to hold an actual certificate and pass it.
    ///
    /// # Errors
    ///
    /// [`TlsError::BadAdditionalRoot`] if `pem` contains no `CERTIFICATE` block, one that does not
    /// decode, or one whose DER is not a usable X.509 trust anchor. An empty or non-certificate
    /// PEM is an error rather than a no-op, because a silently-ignored dev root produces a refusal
    /// that looks like the hatch does not work.
    pub fn trusting_additional_root_pem(mut self, pem: &str) -> Result<Self, TlsError> {
        let mut added = 0usize;
        for block in rustls_pki_types::pem::PemObject::pem_slice_iter(pem.as_bytes()) {
            let certificate: CertificateDer<'static> =
                block.map_err(|err| TlsError::BadAdditionalRoot {
                    detail: format!("{err:?}"),
                })?;
            // The PEM reader checks the label and the base64 envelope and **not** the DER inside
            // it, so `-----BEGIN CERTIFICATE-----` around any well-formed base64 parses happily.
            // Without this probe the failure would surface a connection later, as an
            // unknown-issuer refusal, and the operator would be looking at the relay's
            // certificate instead of at the one they supplied. Rejected alternative: leave it to
            // `resolve()`, which does catch it — but by then the caller has been told the policy
            // was built.
            RootCertStore::empty()
                .add(certificate.clone())
                .map_err(|err| TlsError::BadAdditionalRoot {
                    detail: format!(
                        "the PEM decoded but is not a usable X.509 trust anchor: {err:?}"
                    ),
                })?;
            self.additional_roots.push(certificate);
            added += 1;
        }
        if added == 0 {
            return Err(TlsError::BadAdditionalRoot {
                detail: "the supplied PEM contained no CERTIFICATE block".to_owned(),
            });
        }
        Ok(self)
    }

    /// Which anchors this policy uses.
    #[must_use]
    pub fn anchors(&self) -> TrustAnchors {
        self.anchors
    }

    /// How many roots were added by [`Self::trusting_additional_root_pem`]. Non-zero means this
    /// process has extended its trust beyond the machine's, which is worth being able to log.
    #[must_use]
    pub fn additional_root_count(&self) -> usize {
        self.additional_roots.len()
    }

    /// Resolve to a rustls configuration, reporting where the anchors came from.
    ///
    /// Callers that only want to connect should use [`Self::connector`]; this exists for `cadred`'s
    /// HTTP transport, which drives `tokio-rustls` over its own `TcpStream` rather than going
    /// through `tokio-tungstenite`.
    ///
    /// # Errors
    ///
    /// [`TlsError::NoTrustAnchors`] when nothing usable could be assembled, and
    /// [`TlsError::Configuration`] if rustls rejects the provider/version combination.
    pub fn resolve(&self) -> Result<TrustDecision, TlsError> {
        let mut store = RootCertStore::empty();
        let mut fallback_reason = None;
        let mut platform_refusal = None;

        match self.anchors {
            TrustAnchors::Platform => {
                let loaded = rustls_native_certs::load_native_certs();
                let total = loaded.certs.len();
                let reported_errors = !loaded.errors.is_empty();
                let (added, _ignored) = store.add_parsable_certificates(loaded.certs);
                if added == 0 {
                    let context = format!(
                        "found {total} certificate(s), none usable as an anchor; loader errors: \
                         {:?}",
                        loaded.errors
                    );
                    match platform_fallback(total, reported_errors, explicit_store_override()) {
                        Fallback::UseBundledRoots => {
                            fallback_reason = Some(format!(
                                "the platform trust store yielded no usable anchors ({context})"
                            ));
                            store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
                        }
                        // **Not** an early return. A process that pinned its own root with
                        // `trusting_additional_root_pem` has a complete, deliberately narrow trust
                        // set that does not need the machine's store at all, and refusing it here
                        // would break the self-signed-dev-relay case on exactly the machines whose
                        // store is broken. The emptiness check below is what decides.
                        Fallback::Refuse(why) => {
                            platform_refusal = Some(format!("{why} ({context})"));
                        }
                    }
                }
            }
            TrustAnchors::BundledMozillaRoots => {
                store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            }
        }

        let platform_anchor_count = store.len();
        for root in &self.additional_roots {
            store
                .add(root.clone())
                .map_err(|err| TlsError::BadAdditionalRoot {
                    detail: format!("{err:?}"),
                })?;
        }

        if store.is_empty() {
            return Err(TlsError::NoTrustAnchors {
                detail: platform_refusal.or(fallback_reason).unwrap_or_else(|| {
                    "neither the platform store nor the bundled root program produced an anchor"
                        .to_owned()
                }),
            });
        }

        // `builder_with_provider` rather than `builder`: see the module docs. `builder` reads a
        // process-wide default that does not exist unless something installed one, and *panics*
        // when two providers are compiled in. Naming ring here makes the choice deterministic
        // regardless of what else the binary links.
        let config =
            ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .map_err(|err| TlsError::Configuration {
                    detail: err.to_string(),
                })?
                .with_root_certificates(store)
                .with_no_client_auth();

        Ok(TrustDecision {
            config: Arc::new(config),
            anchors: self.anchors,
            platform_anchor_count,
            additional_root_count: self.additional_roots.len(),
            fallback_reason,
            platform_refusal,
        })
    }

    /// The connector `tokio-tungstenite` needs for a `wss://` dial.
    ///
    /// Prefer [`Self::resolve`] plus [`TrustDecision::connector`] when the caller can hold on to
    /// the decision: the provenance it carries is what makes a later unknown-issuer refusal
    /// legible, and this method throws it away.
    ///
    /// # Errors
    ///
    /// As [`Self::resolve`].
    pub fn connector(&self) -> Result<tokio_tungstenite::Connector, TlsError> {
        Ok(self.resolve()?.connector())
    }
}

/// What to do when the platform trust store produced no usable anchor.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Fallback {
    /// Use the bundled Mozilla root program. Verification stays on; the anchors are a public root
    /// program rather than this machine's.
    UseBundledRoots,
    /// Refuse, because falling back here would trust *more* than the machine was configured to.
    Refuse(String),
}

/// The rule for when the bundled root program may stand in for the platform store.
///
/// Only ever consulted when the store produced **zero** usable anchors. A pure function so the
/// rule can be tested exhaustively — none of these states is reachable on a developer machine, so
/// a test that drove `resolve()` would be testing nothing.
///
/// The cases it exists to separate:
///
/// - **nothing there at all** (`total == 0`, no loader errors, no override): a scratch container
///   with no `ca-certificates` package. `rustls-native-certs` reaches this through
///   `openssl_probe::probe()` finding no file and no directory, which reports **no error** — that
///   silence is precisely what distinguishes "there is no store" from "there is one and it broke".
///   This is the deployment the single-static-binary goal names, the machine trusts nothing
///   either way, and the bundled roots are a floor rather than a widening.
/// - **the loader reported errors**: a store that exists and could not be read — permissions, a
///   corrupt file, `SSL_CERT_FILE` pointing at something unopenable, a Windows store that would
///   not open. Substituting ~150 public CAs here is trust-widening dressed as resilience, and it
///   is indistinguishable from the case above unless the errors are looked at. Refuse.
/// - **a store that exists and is unusable** (`total > 0`, none parsable): certificates were found
///   and none could be used. Same argument. Refuse.
/// - **an explicitly named store** (`SSL_CERT_FILE`/`SSL_CERT_DIR` set): the operator pointed this
///   process at a specific trust set. If it yielded nothing, quietly trusting the entire Mozilla
///   program instead is the opposite of what they asked for — and it is exactly how a restricted
///   trust configuration becomes an unrestricted one without a log line. Refuse, naming the
///   variable.
///
/// A refusal here is not automatically fatal: [`TlsPolicy::resolve`] still adds any root the
/// process pinned, and only fails if nothing at all remains.
fn platform_fallback(
    total: usize,
    loader_reported_errors: bool,
    override_variable: Option<&str>,
) -> Fallback {
    if let Some(variable) = override_variable {
        return Fallback::Refuse(format!(
            "{variable} names the trust store this process must use and it produced no usable \
             anchor. Refusing to substitute the bundled Mozilla root program for a trust store \
             this process was explicitly pointed at"
        ));
    }
    if loader_reported_errors {
        return Fallback::Refuse(
            "the platform trust store could not be read. Refusing to substitute the bundled \
             Mozilla root program for a store that exists and failed to load — that would widen \
             trust to cover a fault"
                .to_owned(),
        );
    }
    if total > 0 {
        return Fallback::Refuse(
            "the platform trust store contains certificates but none usable as an anchor. \
             Refusing to substitute the bundled Mozilla root program for a store the machine has"
                .to_owned(),
        );
    }
    Fallback::UseBundledRoots
}

/// Which environment variable, if any, names the trust store `rustls-native-certs` was told to
/// read.
///
/// Both are read by `CertPaths::from_env` in `rustls-native-certs 0.8.4`'s `lib.rs` — **not** in
/// its per-platform modules — so both apply on Windows and macOS as well as Unix, and if either is
/// set the platform store is not consulted at all. (A review flagged `SSL_CERT_DIR` as
/// Unix-only; the crate's source says otherwise, and its own doc table lists both without a
/// platform qualifier.)
fn explicit_store_override() -> Option<&'static str> {
    ["SSL_CERT_FILE", "SSL_CERT_DIR"]
        .into_iter()
        .find(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
}

/// The outcome of resolving a [`TlsPolicy`]: the rustls config plus where its anchors came from.
///
/// The provenance is carried rather than logged because it is the answer to the question an
/// unknown-issuer refusal raises — "did it even read my trust store?" — and a log line written at
/// startup is not there when the refusal happens.
#[derive(Clone, Debug)]
pub struct TrustDecision {
    config: Arc<ClientConfig>,
    anchors: TrustAnchors,
    platform_anchor_count: usize,
    additional_root_count: usize,
    fallback_reason: Option<String>,
    /// Set when the platform anchors were refused ([`platform_fallback`] said so) and the
    /// configuration stands on this process's pinned roots alone.
    platform_refusal: Option<String>,
}

impl TrustDecision {
    /// The rustls configuration.
    #[must_use]
    pub fn config(&self) -> Arc<ClientConfig> {
        Arc::clone(&self.config)
    }

    /// The connector `tokio-tungstenite` needs for a `wss://` dial.
    #[must_use]
    pub fn connector(&self) -> tokio_tungstenite::Connector {
        tokio_tungstenite::Connector::Rustls(Arc::clone(&self.config))
    }

    /// The sentence to append to a TLS failure so that "unknown issuer" is not the whole story.
    ///
    /// `Some` whenever this configuration is **not** simply the machine's trust store: either the
    /// bundled roots stood in for it, or its anchors were refused and only this process's pinned
    /// roots remain. That is the difference between "your relay's CA is not public" and "this
    /// process never saw your corporate root", and an operator reading a refusal has no other way
    /// to tell.
    #[must_use]
    pub fn refusal_note(&self) -> Option<String> {
        if let Some(why) = &self.platform_refusal {
            return Some(format!(
                "verified against this process's own pinned root(s) only, because {why}"
            ));
        }
        self.fallback_reason
            .as_ref()
            .map(|why| format!("verified against the bundled Mozilla roots because {why}"))
    }

    /// Which anchor source was asked for.
    #[must_use]
    pub fn anchors(&self) -> TrustAnchors {
        self.anchors
    }

    /// How many anchors came from the anchor source (platform store, or the bundled set when it
    /// fell back).
    #[must_use]
    pub fn anchor_count(&self) -> usize {
        self.platform_anchor_count
    }

    /// How many roots this process added on top. See
    /// [`TlsPolicy::trusting_additional_root_pem`].
    #[must_use]
    pub fn additional_root_count(&self) -> usize {
        self.additional_root_count
    }

    /// Why the bundled root program was used instead of the platform store, if it was.
    ///
    /// `Some` here is the thing to quote when a handshake later fails with an unknown issuer: it
    /// distinguishes "your relay's CA is not public" from "this process could not read your trust
    /// store, so it never saw your corporate root".
    #[must_use]
    pub fn fallback_reason(&self) -> Option<&str> {
        self.fallback_reason.as_deref()
    }

    /// A one-line description for a log or an error message.
    #[must_use]
    pub fn describe(&self) -> String {
        let source = match (self.anchors, self.fallback_reason.is_some()) {
            _ if self.platform_refusal.is_some() => {
                "no anchor source (the platform store was refused)"
            }
            (TrustAnchors::Platform, false) => "the platform trust store",
            (TrustAnchors::Platform, true) => "the bundled Mozilla roots (platform store unusable)",
            (TrustAnchors::BundledMozillaRoots, _) => "the bundled Mozilla roots",
        };
        format!(
            "{} anchors from {source}, plus {} root(s) trusted by this process",
            self.platform_anchor_count, self.additional_root_count
        )
    }
}

/// Refuse a URL this stack cannot honour, before anything is dialled.
///
/// Covers the two silent-downgrade shapes: a scheme that is not a WebSocket scheme, and a proxy
/// that would be ignored. Returns `Ok(())` for a URL this build can genuinely reach.
///
/// Reads `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` (and their lower-case spellings, which is the
/// convention every other tool follows) and `NO_PROXY`. Loopback is never proxied.
///
/// # Errors
///
/// [`TlsError::UnsupportedScheme`] or [`TlsError::ProxyUnsupported`].
pub fn refuse_unreachable_url(url: &str) -> Result<(), TlsError> {
    refuse_unreachable_url_with(url, &EnvProxyConfig)
}

/// Where the proxy settings come from. Exists so the refusal can be tested without mutating the
/// process environment — `std::env::set_var` is racy across the threads a `#[tokio::test]` runs on
/// and is `unsafe` from the 2024 edition, so a test that set `HTTPS_PROXY` would be both flaky and
/// a lint failure.
pub trait ProxyConfig {
    /// The value of an environment variable, or `None`.
    fn get(&self, name: &str) -> Option<String>;
}

/// The real environment.
#[derive(Clone, Copy, Debug)]
pub struct EnvProxyConfig;

impl ProxyConfig for EnvProxyConfig {
    fn get(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
}

/// [`refuse_unreachable_url`] against a supplied proxy configuration.
///
/// # Errors
///
/// As [`refuse_unreachable_url`].
pub fn refuse_unreachable_url_with(url: &str, proxies: &dyn ProxyConfig) -> Result<(), TlsError> {
    let (scheme, rest) = url
        .split_once("://")
        .ok_or_else(|| TlsError::UnsupportedScheme {
            url: url.to_owned(),
            hint: String::new(),
        })?;
    // URI schemes are case-insensitive (RFC 3986 §3.1) and tungstenite treats them so. Comparing
    // case-sensitively would have refused `WSS://` as an unknown scheme — a refusal, so it fails
    // closed rather than open, but a wrong one.
    let scheme = scheme.to_ascii_lowercase();
    let secure = match scheme.as_str() {
        "ws" => false,
        "wss" => true,
        other => {
            let hint = match other {
                "http" => " (did you mean ws://?)".to_owned(),
                "https" => " (did you mean wss://?)".to_owned(),
                _other => String::new(),
            };
            return Err(TlsError::UnsupportedScheme {
                url: url.to_owned(),
                hint,
            });
        }
    };

    let host = host_of(rest);
    if host.is_empty() {
        return Err(TlsError::UnsupportedScheme {
            url: url.to_owned(),
            hint: " (no host)".to_owned(),
        });
    }
    // Loopback is exempt unconditionally, and not because `NO_PROXY` usually lists it: the local
    // daemon link is `127.0.0.1` by construction (`server.ts:68`), and a machine that happens to
    // export `ALL_PROXY` for its internet traffic must not stop being able to talk to its own
    // daemon. This is also what keeps every existing loopback test in this workspace unaffected.
    if is_loopback_host(&host) {
        return Ok(());
    }
    // The *effective* port, defaulted from the scheme, because a `NO_PROXY` entry that names a
    // port names an authority and `relay.example:443` must not exempt `relay.example:8443`.
    let port = port_of(rest).unwrap_or(if secure { 443 } else { 80 });
    if no_proxy_covers(&host, port, proxies) {
        return Ok(());
    }

    // Order matters: the scheme-specific variable wins over `ALL_PROXY`, which is what curl and
    // every proxy-aware client do.
    let candidates: &[&str] = if secure {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    for variable in candidates {
        if let Some(value) = proxies.get(variable) {
            let value = value.trim();
            if !value.is_empty() {
                return Err(TlsError::ProxyUnsupported {
                    host,
                    variable: (*variable).to_owned(),
                    proxy: value.to_owned(),
                });
            }
        }
    }
    Ok(())
}

/// The host from everything after `://`, normalised: lower-cased, no userinfo, no port, no
/// brackets, no root-label trailing dot.
///
/// This is not a URL parser and does not try to be one; `url`/`http::Uri` were both rejected in
/// this workspace's manifests for a crate that needed one `str` operation. The consequence is
/// stated rather than hidden: this reads a *few* URLs differently from a standards parser
/// (punycode is not applied, `127.1` is not recognised as `127.0.0.1`), and in every such case the
/// disagreement produces a **refusal with a message**, never a silent direct dial. The failure
/// direction is what makes a hand parser acceptable here.
fn host_of(rest: &str) -> String {
    let authority = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    // Userinfo can contain `@`; the *last* one separates it from the host.
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    // An IPv6 literal is bracketed and full of colons, so "contains `:`" is the wrong question —
    // the same trap `cadred/src/http.rs` documents on its own parser.
    let host = match authority.rfind(']') {
        Some(bracket) => &authority[..=bracket],
        None => authority.split(':').next().unwrap_or(authority),
    };
    normalise_host(host)
}

/// Lower-case, unbracket, and drop the DNS root label's trailing dot. `localhost.` and `localhost`
/// are the same name to a resolver, and treating them differently would have made a trailing dot
/// turn off the loopback exemption.
fn normalise_host(host: &str) -> String {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn is_loopback_host(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    host.parse::<std::net::IpAddr>()
        .is_ok_and(|address| address.is_loopback())
}

/// The port from an authority, if it carries one.
fn port_of(rest: &str) -> Option<u16> {
    let authority = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let tail = match authority.rfind(']') {
        Some(bracket) => &authority[bracket + 1..],
        // Unbracketed and more than one colon is an IPv6 literal with no port, not `host:port`.
        None if authority.matches(':').count() != 1 => return None,
        None => authority,
    };
    tail.rsplit_once(':')
        .and_then(|(_, port)| port.parse().ok())
}

/// `NO_PROXY` semantics as every other client implements them: `*` means everything, entries match
/// the host exactly or as a dot-suffix, and a leading dot is ignored.
///
/// An entry may also carry a port (`relay.example:8790`), which curl and Go's `httpproxy` both
/// accept, and when it does it names an **authority**: it exempts that host on that port only.
///
/// The first version discarded the port on both sides, on the theory that this function only ever
/// decides whether to *stop refusing* and so an over-broad match is generous rather than unsafe.
/// A review was right that this is backwards: `NO_PROXY=relay.example:443` would have exempted
/// `wss://relay.example:8443` from the proxy refusal and let it dial direct — an authority the
/// operator never exempted. Failing open on the one guarantee this module makes is exactly the
/// bug it exists to prevent.
fn no_proxy_covers(host: &str, port: u16, proxies: &dyn ProxyConfig) -> bool {
    let Some(list) = proxies.get("NO_PROXY").or_else(|| proxies.get("no_proxy")) else {
        return false;
    };
    for entry in list.split(',') {
        let entry = entry.trim().trim_start_matches('.');
        if entry.is_empty() {
            continue;
        }
        if entry == "*" {
            return true;
        }
        // Same bracketed-IPv6 trap as `host_of`: `[::1]:8790` must lose the `:8790` and not the
        // address, and a bare `::1` must keep all of its colons.
        let (name, entry_port) = match entry.rfind(']') {
            Some(bracket) => (&entry[..=bracket], entry[bracket + 1..].strip_prefix(':')),
            None if entry.matches(':').count() == 1 => {
                let (name, port) = entry.split_once(':').expect("one colon");
                (name, Some(port))
            }
            None => (entry, None),
        };
        if let Some(wanted) = entry_port {
            // An unparseable port is not a port. Treating `host:notanumber` as a bare host would
            // widen the exemption; skipping the entry keeps the refusal.
            if wanted.parse::<u16>() != Ok(port) {
                continue;
            }
        }
        let name = normalise_host(name);
        if name == host || host.ends_with(&format!(".{name}")) {
            return true;
        }
    }
    false
}

/// Read a failed WebSocket dial as a **certificate** refusal, when that is what it was.
///
/// Exists so callers can classify a certificate refusal as *terminal*. It is not a transient
/// network fault: redialling a certificate this client will not accept produces the same answer
/// every time, and a client that retried it forever would look like an outage instead of a
/// misconfiguration.
///
/// # Why this is narrow, and what it deliberately does not catch
///
/// It matches only the certificate-shaped `rustls::Error`s. The first version matched *any*
/// `rustls::Error` plus any `io::ErrorKind::InvalidData`, and that was wrong in the dangerous
/// direction: `rustls::Error` also covers `AlertReceived`, `DecryptError`, `PeerMisbehaved`,
/// `InvalidMessage` and friends — a relay under load that sends one malformed record, or a
/// middlebox that mangles one, would have been classified as a permanent refusal and the client
/// would have stopped redialling a relay that was merely having a bad second. Those stay
/// retryable transport failures. `InvalidData` with no `rustls::Error` inside it is not a TLS
/// verdict at all and is no longer treated as one.
///
/// The rustls error is recovered by downcast rather than by matching on the message text —
/// `tokio-rustls` wraps it in `io::Error::new(ErrorKind::InvalidData, rustls::Error)` — so this
/// keeps working if rustls rewords "UnknownIssuer".
#[must_use]
pub fn certificate_refusal(error: &tokio_tungstenite::tungstenite::Error) -> Option<String> {
    use tokio_tungstenite::tungstenite::error::TlsError;
    use tokio_tungstenite::tungstenite::Error;
    match error {
        // A host name rustls cannot represent as a `ServerName`. Terminal for the same reason: the
        // URL will not spell itself differently on the next attempt.
        Error::Tls(TlsError::InvalidDnsName) => {
            Some("the host name is not one TLS can verify a certificate against".to_owned())
        }
        Error::Tls(TlsError::Rustls(inner)) => certificate_error(inner),
        Error::Io(io) => io
            .get_ref()
            .and_then(|source| source.downcast_ref::<rustls::Error>())
            .and_then(certificate_error),
        // Includes `Error::Tls(TlsError::Native(_))`, which cannot occur: the `native-tls` feature
        // is not enabled, so that variant is not even compiled in.
        _ => None,
    }
}

/// `Some` for the rustls errors that mean "this certificate will never be acceptable".
fn certificate_error(error: &rustls::Error) -> Option<String> {
    matches!(
        error,
        rustls::Error::InvalidCertificate(_)
            | rustls::Error::InvalidCertRevocationList(_)
            | rustls::Error::NoCertificatesPresented
    )
    .then(|| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct FakeEnv(HashMap<String, String>);

    impl FakeEnv {
        fn of(pairs: &[(&str, &str)]) -> Self {
            Self(
                pairs
                    .iter()
                    .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                    .collect(),
            )
        }
    }

    impl ProxyConfig for FakeEnv {
        fn get(&self, name: &str) -> Option<String> {
            self.0.get(name).cloned()
        }
    }

    const NONE: &[(&str, &str)] = &[];

    #[test]
    fn only_websocket_schemes_are_accepted() {
        let env = FakeEnv::of(NONE);
        assert!(refuse_unreachable_url_with("ws://relay.example:8790/relay/v1", &env).is_ok());
        assert!(refuse_unreachable_url_with("wss://relay.example/relay/v1", &env).is_ok());

        // The mistake worth a message: an https URL handed to a WebSocket client.
        let err = refuse_unreachable_url_with("https://relay.example", &env).unwrap_err();
        assert!(err.to_string().contains("did you mean wss://"), "{err}");
        let err = refuse_unreachable_url_with("http://relay.example", &env).unwrap_err();
        assert!(err.to_string().contains("did you mean ws://"), "{err}");
        assert!(refuse_unreachable_url_with("relay.example:8790", &env).is_err());
        assert!(refuse_unreachable_url_with("wss://", &env).is_err());
        // RFC 3986 §3.1: schemes are case-insensitive. Refusing `WSS://` as unknown would fail
        // closed rather than open, but it would still be wrong.
        assert!(refuse_unreachable_url_with("WSS://relay.example", &env).is_ok());
        assert!(refuse_unreachable_url_with("Ws://relay.example", &env).is_ok());
    }

    /// The local seam must keep working on a machine whose environment proxies the internet.
    #[test]
    fn loopback_is_never_proxied() {
        let env = FakeEnv::of(&[
            ("ALL_PROXY", "socks5://127.0.0.1:1080"),
            ("HTTPS_PROXY", "http://proxy:3128"),
        ]);
        assert!(refuse_unreachable_url_with("ws://127.0.0.1:8790", &env).is_ok());
        assert!(refuse_unreachable_url_with("ws://localhost:8790/x", &env).is_ok());
        assert!(refuse_unreachable_url_with("wss://localhost:8790", &env).is_ok());
        assert!(refuse_unreachable_url_with("ws://[::1]:8790", &env).is_ok());
    }

    /// A configured proxy is refused by name rather than silently bypassed.
    #[test]
    fn a_configured_proxy_is_refused_and_names_itself() {
        let env = FakeEnv::of(&[("HTTPS_PROXY", "http://corp-proxy:3128")]);
        let err = refuse_unreachable_url_with("wss://relay.example/relay/v1", &env).unwrap_err();
        assert_eq!(
            err,
            TlsError::ProxyUnsupported {
                host: "relay.example".to_owned(),
                variable: "HTTPS_PROXY".to_owned(),
                proxy: "http://corp-proxy:3128".to_owned(),
            }
        );
        // …and the message says what to do about it.
        let rendered = err.to_string();
        assert!(rendered.contains("NO_PROXY"), "{rendered}");

        // A `ws://` target is governed by HTTP_PROXY, not HTTPS_PROXY.
        assert!(refuse_unreachable_url_with("ws://relay.example", &env).is_ok());
        let http = FakeEnv::of(&[("http_proxy", "http://corp-proxy:3128")]);
        assert!(refuse_unreachable_url_with("ws://relay.example", &http).is_err());
        assert!(refuse_unreachable_url_with("wss://relay.example", &http).is_ok());

        // ALL_PROXY covers both.
        let all = FakeEnv::of(&[("all_proxy", "socks5://corp:1080")]);
        assert!(refuse_unreachable_url_with("ws://relay.example", &all).is_err());
        assert!(refuse_unreachable_url_with("wss://relay.example", &all).is_err());

        // An empty value is how a shell unsets one of these in practice.
        let blank = FakeEnv::of(&[("HTTPS_PROXY", "   ")]);
        assert!(refuse_unreachable_url_with("wss://relay.example", &blank).is_ok());
    }

    #[test]
    fn no_proxy_exempts_a_host_and_its_subdomains() {
        let env = FakeEnv::of(&[
            ("HTTPS_PROXY", "http://corp-proxy:3128"),
            (
                "NO_PROXY",
                "example.com, .internal, ported.test:8790, [2001:db8::5]:443",
            ),
        ]);
        assert!(refuse_unreachable_url_with("wss://example.com", &env).is_ok());
        assert!(refuse_unreachable_url_with("wss://relay.example.com", &env).is_ok());
        assert!(refuse_unreachable_url_with("wss://relay.internal", &env).is_ok());
        assert!(refuse_unreachable_url_with("wss://elsewhere.test", &env).is_err());
        // An entry carrying a port names an *authority*: that host on that port and no other.
        assert!(refuse_unreachable_url_with("wss://ported.test:8790/x", &env).is_ok());
        assert!(
            refuse_unreachable_url_with("wss://ported.test:8443/x", &env).is_err(),
            "a port-qualified NO_PROXY entry must not exempt a different port"
        );
        // …including when the port is the scheme's default rather than written out.
        assert!(refuse_unreachable_url_with("wss://[2001:db8::5]", &env).is_ok());
        assert!(refuse_unreachable_url_with("wss://[2001:db8::5]:8790", &env).is_err());
        // A bare host entry still covers every port.
        assert!(refuse_unreachable_url_with("wss://example.com:9999", &env).is_ok());
        // The DNS root label is not a different host.
        assert!(refuse_unreachable_url_with("wss://example.com./x", &env).is_ok());
        assert!(refuse_unreachable_url_with("ws://localhost./x", &env).is_ok());
        // …and an unbracketed IPv6 entry is not mistaken for `host:port`.
        let six = FakeEnv::of(&[("HTTPS_PROXY", "http://p:1"), ("NO_PROXY", "2001:db8::9")]);
        assert!(refuse_unreachable_url_with("wss://[2001:db8::9]", &six).is_ok());
        assert!(refuse_unreachable_url_with("wss://elsewhere.test", &six).is_err());

        let star = FakeEnv::of(&[("HTTPS_PROXY", "http://corp:3128"), ("no_proxy", "*")]);
        assert!(refuse_unreachable_url_with("wss://anything.test", &star).is_ok());
    }

    #[test]
    fn the_host_is_extracted_the_way_a_url_parser_would() {
        assert_eq!(host_of("Relay.Example:8790/relay/v1"), "relay.example");
        assert_eq!(host_of("user:pa@ss@relay.example/x"), "relay.example");
        assert_eq!(host_of("[2001:db8::1]:8790/x"), "2001:db8::1");
        assert_eq!(host_of("[::1]"), "::1");
        assert_eq!(host_of("host?query"), "host");
        assert_eq!(host_of("host#frag"), "host");
    }

    /// The default policy resolves to a working configuration on the machine running the tests,
    /// and says where its anchors came from. Asserting `> 0` rather than a number: the platform
    /// store's size is the machine's business, but "zero anchors" would mean every `wss://`
    /// connection refuses and is worth failing on.
    #[test]
    fn the_default_policy_produces_anchors() {
        let decision = TlsPolicy::default()
            .resolve()
            .expect("a default trust policy resolves");
        assert!(decision.anchor_count() > 0, "{}", decision.describe());
        assert_eq!(decision.additional_root_count(), 0);
        assert_eq!(TlsPolicy::default(), TlsPolicy::platform());
    }

    /// The bundled set is present and non-trivial, so the platform-store fallback has somewhere to
    /// fall back *to*. A `webpki-roots` that compiled to an empty slice would make the floor
    /// imaginary.
    #[test]
    fn the_bundled_root_program_is_a_usable_floor() {
        let decision = TlsPolicy::bundled_roots_only()
            .resolve()
            .expect("bundled roots resolve");
        assert!(decision.anchor_count() > 50, "{}", decision.describe());
        assert_eq!(decision.fallback_reason(), None);
    }

    /// The escape hatch adds an anchor; a PEM with no certificate in it is an error rather than a
    /// silent no-op.
    #[test]
    fn an_additional_root_is_added_and_a_bad_one_is_refused() {
        let ca = crate::tls::tests::self_signed_pem();
        let policy = TlsPolicy::platform()
            .trusting_additional_root_pem(&ca)
            .expect("a valid CA PEM is accepted");
        assert_eq!(policy.additional_root_count(), 1);
        let decision = policy.resolve().expect("resolves");
        assert_eq!(decision.additional_root_count(), 1);
        assert!(
            decision.describe().contains("1 root(s)"),
            "{}",
            decision.describe()
        );

        assert!(matches!(
            TlsPolicy::platform().trusting_additional_root_pem(""),
            Err(TlsError::BadAdditionalRoot { .. })
        ));
        assert!(matches!(
            TlsPolicy::platform().trusting_additional_root_pem(
                "-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n"
            ),
            Err(TlsError::BadAdditionalRoot { .. })
        ));
    }

    /// The fallback rule, exhaustively. The three cases cannot be reached on a developer machine
    /// (which has a working trust store), so the decision is a pure function and this is the test
    /// that actually exercises it.
    #[test]
    fn the_bundled_floor_only_covers_a_machine_with_no_store() {
        // No store at all, no loader errors, nobody named one: the container case the floor
        // exists for. `openssl_probe` finding nothing reports no error, which is what makes this
        // distinguishable from the row below.
        assert_eq!(platform_fallback(0, false, None), Fallback::UseBundledRoots);

        // A store that exists and could not be read. Falling back here would widen trust to
        // paper over a fault, which is the row a second review caught.
        let Fallback::Refuse(why) = platform_fallback(0, true, None) else {
            panic!("a store that failed to load must not fall back")
        };
        assert!(why.contains("failed to load"), "{why}");

        // A store that exists and is unusable. Substituting the public root program here would
        // trust ~150 CAs the machine does not.
        let Fallback::Refuse(why) = platform_fallback(40, false, None) else {
            panic!("a broken-but-present store must not fall back")
        };
        assert!(why.contains("store the machine has"), "{why}");

        // An explicitly named store that produced nothing. The operator's instruction wins over
        // the floor, and the message says which variable.
        let Fallback::Refuse(why) = platform_fallback(0, false, Some("SSL_CERT_FILE")) else {
            panic!("an explicit store override must not fall back")
        };
        assert!(why.contains("SSL_CERT_FILE"), "{why}");
        assert!(matches!(
            platform_fallback(7, false, Some("SSL_CERT_DIR")),
            Fallback::Refuse(_)
        ));
    }

    /// Only certificate-shaped rustls errors are terminal.
    ///
    /// The first version of `certificate_refusal` matched **any** `rustls::Error` plus any
    /// `InvalidData` io error, which would have made a single malformed record or a received alert
    /// permanently stop the relay client's redial loop. Each `assert` below is one of those.
    #[test]
    fn only_certificate_errors_are_read_as_refusals() {
        use std::io;
        use tokio_tungstenite::tungstenite::error::TlsError;
        use tokio_tungstenite::tungstenite::Error;

        let wrapped =
            |err: rustls::Error| Error::Io(io::Error::new(io::ErrorKind::InvalidData, err));

        // What tokio-rustls actually produces for an untrusted chain.
        let refusal = certificate_refusal(&wrapped(rustls::Error::InvalidCertificate(
            rustls::CertificateError::UnknownIssuer,
        )));
        assert_eq!(
            refusal.as_deref(),
            Some("invalid peer certificate: UnknownIssuer")
        );
        assert!(certificate_refusal(&wrapped(rustls::Error::NoCertificatesPresented)).is_some());

        // …and everything that is a transient TLS or transport problem is not.
        assert_eq!(
            certificate_refusal(&wrapped(rustls::Error::DecryptError)),
            None
        );
        assert_eq!(
            certificate_refusal(&wrapped(rustls::Error::AlertReceived(
                rustls::AlertDescription::InternalError
            ))),
            None
        );
        assert_eq!(
            certificate_refusal(&wrapped(rustls::Error::InvalidMessage(
                rustls::InvalidMessage::InvalidContentType
            ))),
            None
        );
        // An `InvalidData` with no rustls error inside it is not a TLS verdict at all.
        assert_eq!(
            certificate_refusal(&Error::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                "some other decoder"
            ))),
            None
        );
        assert_eq!(
            certificate_refusal(&Error::Io(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "nothing listening"
            ))),
            None
        );

        // The `Error::Tls` arms.
        assert!(certificate_refusal(&Error::Tls(TlsError::InvalidDnsName)).is_some());
        assert!(certificate_refusal(&Error::Tls(TlsError::Rustls(Box::new(
            rustls::Error::InvalidCertificate(rustls::CertificateError::Expired)
        ))))
        .is_some());
        assert_eq!(
            certificate_refusal(&Error::Tls(TlsError::Rustls(Box::new(
                rustls::Error::PeerSentOversizedRecord
            )))),
            None
        );
    }

    /// A PEM whose base64 decodes but is not X.509 is refused **when the policy is built**, not
    /// later at connect time. Before this check the caller was told the policy was fine and then
    /// saw an unknown-issuer error about the relay's certificate instead of about their own.
    #[test]
    fn a_pem_that_is_not_a_certificate_is_refused_at_the_hatch() {
        use base64::Engine as _;
        let body = base64::engine::general_purpose::STANDARD.encode(b"not a certificate at all");
        let pem = format!("-----BEGIN CERTIFICATE-----\n{body}\n-----END CERTIFICATE-----\n");
        let err = TlsPolicy::platform()
            .trusting_additional_root_pem(&pem)
            .unwrap_err();
        assert!(
            matches!(&err, TlsError::BadAdditionalRoot { detail } if detail.contains("X.509")),
            "{err}"
        );
    }

    /// A self-signed CA PEM, generated rather than committed so it cannot expire in the repo.
    fn self_signed_pem() -> String {
        let key = rcgen::KeyPair::generate().expect("keypair");
        let mut params =
            rcgen::CertificateParams::new(vec!["cadre-tls-unit-test".to_owned()]).expect("params");
        params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        params.self_signed(&key).expect("self-sign").pem()
    }
}
