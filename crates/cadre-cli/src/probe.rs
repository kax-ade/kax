//! The §7.2 probe — a port of `daemon-control/probe.ts`.
//!
//! Classify whatever is (or is not) at the daemon URL in three escalating steps, and never guess.
//! P1 is a TCP connect, P2 is the `daemon.info` handshake, P3 is consistency — the boot nonce and
//! the protocol version.
//!
//! The rule the rest of the design rests on: **adopt what answers, refuse what does not, start
//! nothing over the top of either** (D4). A port that accepts TCP but fails P2 is a conflict to be
//! reported with the offender's pid, not a port to rebind (§7.7).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, DaemonInfoCmd, DaemonInfoResult,
};
use cadre_transport::{TransportClient, TransportClientOptions, PROTOCOL_VERSION};

use crate::errors::{DaemonErrorKind, PortConflict};

pub const TCP_PROBE_TIMEOUT_MS: u64 = 500;
pub const INFO_PROBE_TIMEOUT_MS: u64 = 1_500;

/// D1: one daemon, one URL. The default the CLI and the app both start from.
pub const DEFAULT_DAEMON_PORT: u16 = 7878;

#[must_use]
pub fn default_daemon_url() -> String {
    format!("ws://127.0.0.1:{DEFAULT_DAEMON_PORT}")
}

/// P1: something is listening. Cheapest possible check, and the only one free of protocol.
pub async fn tcp_accepting(host: &str, port: u16, timeout_ms: u64) -> bool {
    if port == 0 {
        return false;
    }
    // The literal, bracket-free, is what `TcpStream` wants; `to_socket_addrs` resolves a name.
    let target = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    matches!(
        tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            tokio::net::TcpStream::connect(target)
        )
        .await,
        Ok(Ok(_))
    )
}

/// P2: ask the daemon to identify itself.
///
/// Answered before authentication by design (§12.3), so the `token` is optional here too. When it
/// is known it is presented first, so the connection is authenticated; when it is not, the probe
/// sends `daemon.info` alone, because a hello without the token is refused outright.
///
/// **The probe deliberately does not declare `protocolVersion` in its hello.** A versioned hello is
/// gated, and a gated hello against an incompatible daemon is closed before `daemon.info` can
/// answer — which would turn the one case the probe exists to diagnose ("running, but speaking a
/// version you cannot use") into the least useful classification it has ("not a CADRE daemon").
///
/// The timeout covers the **whole** exchange including the WebSocket upgrade, because the case this
/// has to survive is a listener that accepts the TCP connection and then never speaks.
///
/// # One decode strictness inherited on purpose
///
/// `DaemonInfoResult.startedBy` is a closed enum with no `.catch()` and no `.optional()` on both
/// sides, so a daemon reporting a value neither knows makes the **whole message** undecodable —
/// which here means no `daemon.info.result` event ever arrives, the timeout fires, and
/// [`probe_daemon`] classifies a perfectly healthy daemon as a port conflict. That is the
/// TypeScript's real behaviour (measured in
/// `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md` §2), so parity means reproducing it
/// rather than improving on it: a Rust probe that tolerated an unknown `startedBy` would report
/// `running` for a daemon the desktop app, still on the TypeScript decode, calls a conflict — and
/// two implementations disagreeing about whether a daemon exists is worse than one of them being
/// wrong. The fix, when it comes, belongs in the protocol artifact both are generated from.
pub async fn request_daemon_info(
    url: &str,
    credentials: Option<&cadre_transport::LoopbackCredentials>,
    timeout_ms: u64,
) -> Option<DaemonInfoResult> {
    match request_daemon_info_once(url, credentials, timeout_ms).await {
        Ok(info) => info,
        // Something answered, but not as the daemon this lock names (#995 §1): another state
        // directory's daemon, or an impostor. Ask again on a fresh connection **without** the
        // token, so it is still identified -- its redacted nonce then fails the lock comparison and
        // the caller reports a foreign daemon. Returning nothing here instead made such a daemon
        // read as *unresponsive*, which `daemon stop` answers with a forced kill.
        Err(cadre_transport::IdentityError::NotTheDaemon { .. }) => {
            request_daemon_info_once(url, None, timeout_ms)
                .await
                .ok()
                .flatten()
        }
        Err(_) => None,
    }
}

/// One connection's worth of [`request_daemon_info`]. `Err` only when the identity challenge
/// refused the listener, in which case the token was not sent.
async fn request_daemon_info_once(
    url: &str,
    credentials: Option<&cadre_transport::LoopbackCredentials>,
    timeout_ms: u64,
) -> Result<Option<DaemonInfoResult>, cadre_transport::IdentityError> {
    let client = TransportClient::new(
        url.to_string(),
        TransportClientOptions {
            connect_timeout_ms: timeout_ms,
        },
    );
    let answered = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
        if client.connect().await.is_err() {
            return Ok(None);
        }
        // Without a token, no hello at all: a token-less hello to a daemon that requires one is a
        // wrong token, which ends the connection before `daemon.info` is answered — and would make
        // a healthy daemon read as a port conflict. `daemon.info` alone is answered before
        // authentication (#868 keeps exactly one), redacted by a current daemon (#995 §1).
        //
        // With a token, the listener proves itself first (#995 §1) and the token is sent only then.
        if let Some(credentials) = credentials {
            cadre_transport::present_loopback_token(
                &client,
                url,
                credentials,
                ClientHello {
                    name: "cadre-probe".into(),
                    protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
                    supported_contribution_kinds: Some(
                        cadre_protocol::plugin_roster::all_contribution_kinds(),
                    ),
                    token: None,
                    r#type: ClientHello::TYPE.to_string(),
                    user_id: "cadre-probe".into(),
                },
                timeout_ms,
            )
            .await?;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let tx = Arc::new(Mutex::new(Some(tx)));
        let _subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
            if let DaemonEvent::DaemonInfoResult(info) = event {
                if let Some(tx) = tx.lock().expect("probe channel").take() {
                    let _ = tx.send(info.clone());
                }
            }
        }));
        client.send(&ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
            r#type: DaemonInfoCmd::TYPE.to_string(),
        }));
        Ok(rx.await.ok())
    })
    .await
    .unwrap_or(Ok(None));
    client.close().await;
    answered
}

/// What a direct dial of this machine's daemon presents (#746), and how it first checks that the
/// listener is that daemon (#995 §1). See [`loopback_dial_for`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoopbackDial {
    /// The URL being dialled. The identity challenge binds its port.
    pub url: String,
    /// The token and the boot nonce `daemon.lock` records.
    pub credentials: cadre_transport::LoopbackCredentials,
}

/// The loopback dial for `url`, when `url` is **this machine's** daemon as `daemon.lock` records it.
///
/// Every verb that dials the local daemon directly needs this now that the token is required by
/// default (#746). It is handed out only for `ws://127.0.0.1:<the lock's port>` — the one address the
/// daemon binds. Anything else is not provably the daemon that minted the token, and sending it
/// there would give this user's capability to whatever is listening:
///
/// - another host or port, obviously;
/// - **`localhost` and `[::1]`, deliberately.** The daemon binds IPv4 only, so `[::1]:<port>` is a
///   different socket that another local user may hold, and `localhost` may resolve to it first.
///   A `--url ws://localhost:7878` therefore dials without the token and is refused — the loud
///   failure, rather than a quiet leak.
///
/// Even then the token is not sent blind: [`cadre_transport::present_loopback_token`] makes the
/// listener prove it holds it first (#995 §1), because something else may have taken the port.
#[must_use]
pub fn loopback_dial_for(state_dir: &std::path::Path, url: &str) -> Option<LoopbackDial> {
    if !url.to_ascii_lowercase().starts_with("ws://") {
        return None;
    }
    let (host, port) = parse_daemon_url(url).ok()?;
    if host != "127.0.0.1" {
        return None;
    }
    let record = cadred::lock::read_lock_record(state_dir)?;
    (record.port == port && record.port != 0 && !record.token.is_empty()).then(|| LoopbackDial {
        url: url.to_string(),
        credentials: cadre_transport::LoopbackCredentials {
            token: record.token,
            boot_nonce: Some(record.nonce),
        },
    })
}

/// Just the token of [`loopback_dial_for`].
#[must_use]
pub fn loopback_token_for(state_dir: &std::path::Path, url: &str) -> Option<String> {
    loopback_dial_for(state_dir, url).map(|dial| dial.credentials.token)
}

/// `ws://127.0.0.1:7878` → `("127.0.0.1", 7878)`.
///
/// Hand-parsed rather than through a URL crate, and the reason is proportion: the whole grammar
/// this has to accept is `scheme://[user@]host[:port][/…]`, the one subtlety is that an IPv6
/// literal keeps its brackets in a URL and must lose them before a TCP connect, and pulling in a
/// spec-complete parser for four lines would be the larger risk.
///
/// # Errors
///
/// Refuses rather than probing a URL it misread — the same choice `new URL` forces on the
/// TypeScript.
pub fn parse_daemon_url(url: &str) -> Result<(String, u16), String> {
    let invalid = || format!("invalid daemon url: {url}");
    let after_scheme = url.split_once("://").ok_or_else(invalid)?.1;
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    if authority.is_empty() {
        return Err(invalid());
    }
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let (host, tail) = rest.split_once(']').ok_or_else(invalid)?;
        (host.to_string(), tail.strip_prefix(':').map(str::to_string))
    } else {
        match authority.split_once(':') {
            Some((host, port)) => (host.to_string(), Some(port.to_string())),
            None => (authority.to_string(), None),
        }
    };
    if host.is_empty() {
        return Err(invalid());
    }
    let port = match port {
        None => DEFAULT_DAEMON_PORT,
        Some(port) => port.parse().map_err(|_| invalid())?,
    };
    Ok((host, port))
}

/// P3's protocol comparison. Present only when the daemon speaks a different version.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Skew {
    pub expected: String,
    pub actual: String,
    /// What a *real* client connection would do about it: `false` means a versioned `client.hello`
    /// to this daemon is refused with `daemon.protocol.mismatch`. The probe itself never refuses.
    pub compatible: bool,
}

#[derive(Clone, Debug)]
pub enum ProbeResult {
    Stopped {
        url: String,
    },
    Running {
        url: String,
        info: Box<DaemonInfoResult>,
        /// `false` when a local `daemon.lock` exists and records a different boot (§7.2).
        nonce_matches_lock: bool,
        skew: Option<Skew>,
    },
    Failed {
        url: String,
        kind: DaemonErrorKind,
        reason: String,
        hint: String,
        conflict: Option<PortConflict>,
    },
}

#[derive(Clone, Debug, Default)]
pub struct ProbeOptions {
    pub url: Option<String>,
    /// The loopback token, when the caller could read it from `daemon.lock` (§12.3).
    pub token: Option<String>,
    /// The nonce a local `daemon.lock` records, for P3. Passed in rather than read here:
    /// `daemon.info` is the only source of a daemon's identity, and a loopback-forwarded daemon has
    /// no local lock (§7.2).
    pub expected_nonce: Option<String>,
    pub expected_protocol_version: Option<String>,
    pub tcp_timeout_ms: Option<u64>,
    pub info_timeout_ms: Option<u64>,
    /// Shell out to resolve the offending pid/process name for a port conflict (§7.7).
    pub resolve_conflict: bool,
    /// What `daemon.lock` records, so a daemon that holds its port and has stopped answering is
    /// recognised as itself rather than reported as a stranger (#1368).
    pub lock_holder: Option<LockHolder>,
}

/// The daemon a local `daemon.lock` names. `alive` is measured by the caller, which owns the
/// process probe.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LockHolder {
    pub pid: i64,
    pub port: u16,
    pub alive: bool,
}

/// Is a process with this name a `cadre` binary?
///
/// `cadre` / `cadre.exe` as installed, and the Tauri sidecar's development spelling
/// `cadre-<target triple>`. Not `cadre-desktop`, which is the app and never listens on this port.
#[must_use]
pub fn is_cadre_process_name(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    name == "cadre"
        || name.strip_prefix("cadre-").is_some_and(|triple| {
            ["x86_64-", "aarch64-", "i686-", "arm64-"]
                .iter()
                .any(|arch| triple.starts_with(arch))
        })
}

/// The pid of a **CADRE daemon** that accepts on `port` but did not answer `daemon.info` (#1368).
///
/// Before this, such a daemon was reported as "port … is in use by pid … (cadre), which is not a
/// CADRE daemon" — false, and fatal to recovery, because a stranger on the port is the one thing
/// `stop` and `restart` rightly refuse to touch. Two pieces of evidence identify it, either enough:
///
/// - the OS names the port's owner and it is a `cadre` binary. Another CADRE daemon on this port
///   would have answered, so a `cadre` that does not is a wedged one;
/// - `daemon.lock` records this port and a pid that is still alive, and the OS could not name the
///   owner. Any owner the OS does name and that is not `cadre` stays a conflict: a lock's pid can
///   have been reused. A lock-only identification is reported but never killed (`daemon stop`
///   requires the OS to name a cadre binary).
#[must_use]
pub fn unresponsive_daemon_pid(
    port: u16,
    conflict: Option<&PortConflict>,
    lock: Option<&LockHolder>,
) -> Option<i64> {
    if let Some(owner) = conflict.filter(|c| is_cadre_process_name(&c.process_name)) {
        return Some(owner.pid);
    }
    // An owner the OS *named* and that is not a cadre binary is a stranger, whatever the lock says:
    // the lock's pid may have been reused (raised by an independent review).
    if conflict.is_some() {
        return None;
    }
    lock.filter(|l| l.port == port && port != 0 && l.alive && l.pid > 0)
        .map(|l| l.pid)
}

/// # Errors
///
/// The URL could not be parsed. Every other outcome is a [`ProbeResult`], because "nothing is
/// there" and "something that is not a daemon is there" are answers rather than failures.
pub async fn probe_daemon(options: &ProbeOptions) -> Result<ProbeResult, String> {
    let url = options.url.clone().unwrap_or_else(default_daemon_url);
    let (host, port) = parse_daemon_url(&url)?;

    if !tcp_accepting(
        &host,
        port,
        options.tcp_timeout_ms.unwrap_or(TCP_PROBE_TIMEOUT_MS),
    )
    .await
    {
        return Ok(ProbeResult::Stopped { url });
    }

    let credentials = options
        .token
        .clone()
        .map(|token| cadre_transport::LoopbackCredentials {
            token,
            boot_nonce: options.expected_nonce.clone(),
        });
    let info = request_daemon_info(
        &url,
        credentials.as_ref(),
        options.info_timeout_ms.unwrap_or(INFO_PROBE_TIMEOUT_MS),
    )
    .await;

    let Some(info) = info else {
        let conflict = if options.resolve_conflict {
            resolve_port_owner(port).await
        } else {
            None
        };
        if let Some(pid) =
            unresponsive_daemon_pid(port, conflict.as_ref(), options.lock_holder.as_ref())
        {
            return Ok(ProbeResult::Failed {
                url,
                kind: DaemonErrorKind::Unresponsive,
                reason: format!(
                    "the CADRE daemon on port {port} (pid {pid}) is running but not responding"
                ),
                hint: DaemonErrorKind::Unresponsive.hint().to_string(),
                conflict: Some(conflict.unwrap_or_else(|| PortConflict {
                    pid,
                    // Not "cadre": nothing but the lock vouches for it, and `stop` must know that.
                    process_name: "unknown".to_string(),
                    port,
                })),
            });
        }
        let owner = conflict.as_ref().map_or_else(
            || "another process".to_string(),
            |c| format!("pid {} ({})", c.pid, c.process_name),
        );
        return Ok(ProbeResult::Failed {
            url,
            kind: DaemonErrorKind::PortInUse,
            reason: format!("port {port} is in use by {owner}, which is not a CADRE daemon"),
            hint: DaemonErrorKind::PortInUse.hint().to_string(),
            conflict,
        });
    };

    let expected = options
        .expected_protocol_version
        .clone()
        .unwrap_or_else(|| PROTOCOL_VERSION.to_string());
    let skew = (info.protocol_version != expected).then(|| Skew {
        compatible: cadre_transport::is_protocol_compatible(&expected, &info.protocol_version),
        actual: info.protocol_version.clone(),
        expected,
    });
    Ok(ProbeResult::Running {
        url,
        nonce_matches_lock: options
            .expected_nonce
            .as_ref()
            .is_none_or(|expected| *expected == info.nonce),
        info: Box::new(info),
        skew,
    })
}

/// How long the OS is given to name a port's owner. Diagnostics must never block a verb for long.
const PORT_OWNER_TIMEOUT_MS: u64 = 8_000;

/// §7.7: who holds this port?
///
/// Diagnostics only — the answer is copy for the user, never a decision input, because "not a CADRE
/// daemon" was already established by P2 failing. No PowerShell, no `lsof`, or a permission
/// refusal: report the conflict without the offender.
pub async fn resolve_port_owner(port: u16) -> Option<PortConflict> {
    let output = if cfg!(windows) {
        windows_port_owner(port).await
    } else {
        unix_port_owner(port).await
    };
    output
}

async fn run_diagnostic(program: &str, args: &[String]) -> Option<String> {
    let mut command = cadre_process::tokio_command(program);
    command.args(args).stdin(std::process::Stdio::null());
    // CREATE_NO_WINDOW: Node's `execFile` defaults `windowsHide: true`, and without it every
    // conflict diagnosis flashes a console window at the user. `tokio::process::Command` carries
    // its own `creation_flags`, so no extension trait is imported here.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = tokio::time::timeout(
        Duration::from_millis(PORT_OWNER_TIMEOUT_MS),
        command.kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn windows_port_owner(port: u16) -> Option<PortConflict> {
    let script = [
        &format!("$c = Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue |"),
        "Select-Object -First 1;",
        "if ($null -ne $c) {",
        "  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue;",
        "  Write-Output \"$($c.OwningProcess)`t$(if ($null -ne $p) { $p.ProcessName } else { 'unknown' })\"",
        "}",
    ]
    .join(" ");
    let stdout = run_diagnostic(
        "powershell.exe",
        &[
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            script,
        ],
    )
    .await?;
    let mut fields = stdout.trim().split('\t');
    let pid: i64 = fields.next()?.trim().parse().ok()?;
    let name = fields
        .next()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or("unknown");
    Some(PortConflict {
        pid,
        process_name: name.to_string(),
        port,
    })
}

async fn unix_port_owner(port: u16) -> Option<PortConflict> {
    let stdout = run_diagnostic(
        "lsof",
        &[
            "-nP".into(),
            format!("-iTCP:{port}"),
            "-sTCP:LISTEN".into(),
            "-Fpc".into(),
        ],
    )
    .await?;
    // `-F` output is one field per line, prefixed by its tag: `p<pid>`, `c<command>`.
    let mut pid: Option<i64> = None;
    let mut name: Option<String> = None;
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix('p') {
            if pid.is_none() {
                pid = rest.trim().parse().ok();
            }
        } else if let Some(rest) = line.strip_prefix('c') {
            if name.is_none() {
                name = Some(rest.to_string());
            }
        }
    }
    Some(PortConflict {
        pid: pid?,
        process_name: name.unwrap_or_else(|| "unknown".to_string()),
        port,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #746: the token goes to the daemon that minted it and to nothing else a `--url` can name.
    #[test]
    fn the_loopback_token_is_only_read_out_for_the_locked_daemons_own_url() {
        let dir = std::env::temp_dir().join(format!("cadre-probe-token-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        assert_eq!(
            loopback_token_for(&dir, "ws://127.0.0.1:7878"),
            None,
            "no lock, no token"
        );
        std::fs::write(
            cadred::paths::lock_path(&dir),
            r#"{"schema":1,"pid":1,"port":7878,"nonce":"n","startedAt":"t","startedBy":"foreground","token":"tok"}"#,
        )
        .expect("lock");
        for url in ["ws://127.0.0.1:7878", "WS://127.0.0.1:7878/"] {
            assert_eq!(
                loopback_token_for(&dir, url).as_deref(),
                Some("tok"),
                "{url}"
            );
        }
        // `localhost` and `[::1]` are refused on purpose: the daemon binds IPv4 only, so the IPv6
        // loopback port is a different socket someone else can hold.
        for url in [
            "ws://127.0.0.1:7879",
            "ws://10.0.0.2:7878",
            "wss://127.0.0.1:7878",
            "ws://relay.example:7878",
            "ws://localhost:7878",
            "ws://[::1]:7878",
        ] {
            assert_eq!(
                loopback_token_for(&dir, url),
                None,
                "{url} was handed the token"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_loopback_url_parses_into_host_and_port() {
        assert_eq!(
            parse_daemon_url("ws://127.0.0.1:7878").expect("parse"),
            ("127.0.0.1".into(), 7878)
        );
        assert_eq!(
            parse_daemon_url("ws://localhost").expect("parse"),
            ("localhost".into(), DEFAULT_DAEMON_PORT)
        );
        assert_eq!(
            parse_daemon_url("wss://relay.example/ws").expect("parse"),
            ("relay.example".into(), DEFAULT_DAEMON_PORT)
        );
    }

    #[test]
    fn an_ipv6_literal_loses_its_brackets_because_a_tcp_connect_must_not_see_them() {
        assert_eq!(
            parse_daemon_url("ws://[::1]:7878").expect("parse"),
            ("::1".into(), 7878)
        );
        assert_eq!(
            parse_daemon_url("ws://[::1]").expect("parse"),
            ("::1".into(), DEFAULT_DAEMON_PORT)
        );
    }

    #[test]
    fn a_url_that_cannot_be_read_is_refused_rather_than_probed() {
        // Refusing is the point: a misread URL that "parses" would send the probe somewhere else
        // and report `stopped` for a daemon that is running.
        for bad in [
            "",
            "127.0.0.1:7878",
            "ws://",
            "ws://host:notaport",
            "ws://:7878",
        ] {
            assert!(parse_daemon_url(bad).is_err(), "{bad} should not parse");
        }
    }

    #[test]
    fn an_unknown_started_by_makes_the_whole_info_message_undecodable_here_as_it_does_there() {
        // Parity with `z.enum([...])` and no `.catch()`, asserted so the strictness is a decision
        // on the record rather than an accident of code generation. See `request_daemon_info`.
        let body = |started_by: &str| {
            format!(
                r#"{{"type":"daemon.info.result","bindings":[],"cadreVersion":"0.0.0","capabilities":[],"logFile":"l","nodeVersion":"n","nonce":"x","pid":1,"port":7878,"protocolVersion":"0.1.0","startedAt":"t","startedBy":"{started_by}","stateDir":"s","url":"ws://127.0.0.1:7878"}}"#
            )
        };
        assert!(serde_json::from_str::<DaemonInfoResult>(&body("cli")).is_ok());
        assert!(
            serde_json::from_str::<DaemonInfoResult>(&body("kubernetes")).is_err(),
            "an unknown startedBy must sink the whole message, as it does in the TypeScript"
        );
    }

    #[tokio::test]
    async fn nothing_listening_is_stopped_rather_than_failed() {
        // Port 1 on loopback refuses a connection immediately on both platforms.
        let result = probe_daemon(&ProbeOptions {
            url: Some("ws://127.0.0.1:1".into()),
            ..Default::default()
        })
        .await
        .expect("probe");
        assert!(matches!(result, ProbeResult::Stopped { .. }), "{result:?}");
    }

    #[test]
    fn a_cadre_binary_is_recognised_by_name_and_the_app_is_not() {
        for name in [
            "cadre",
            "cadre.exe",
            "CADRE.EXE",
            "cadre-x86_64-pc-windows-msvc.exe",
            "cadre-aarch64-apple-darwin",
        ] {
            assert!(is_cadre_process_name(name), "{name}");
        }
        for name in [
            "cadre-desktop",
            "cadre-desktop.exe",
            "node",
            "cadrex",
            "python",
        ] {
            assert!(!is_cadre_process_name(name), "{name}");
        }
    }

    /// #1368: the reporter's case, "port 7878 is in use by pid 56132 (cadre), which is not a CADRE
    /// daemon". It was one; it had stopped answering.
    #[test]
    fn a_cadre_process_or_the_locked_pid_that_does_not_answer_is_an_unresponsive_daemon() {
        let owner = |pid: i64, name: &str| PortConflict {
            pid,
            process_name: name.into(),
            port: 7878,
        };
        let lock = |pid: i64, port: u16, alive: bool| LockHolder { pid, port, alive };
        // Named by the OS.
        assert_eq!(
            unresponsive_daemon_pid(7878, Some(&owner(56132, "cadre")), None),
            Some(56132)
        );
        // Named by the lock, with the OS unable to say or agreeing.
        assert_eq!(
            unresponsive_daemon_pid(7878, None, Some(&lock(56132, 7878, true))),
            Some(56132)
        );
        // A named non-cadre owner is a stranger even when its pid matches the lock (pid reuse).
        assert_eq!(
            unresponsive_daemon_pid(
                7878,
                Some(&owner(56132, "node")),
                Some(&lock(56132, 7878, true))
            ),
            None
        );
        // Not ours: a stranger, a lock for another port, a dead lock pid, or a lock contradicted by
        // the OS.
        assert_eq!(
            unresponsive_daemon_pid(7878, Some(&owner(9, "node")), None),
            None
        );
        assert_eq!(unresponsive_daemon_pid(7878, None, None), None);
        assert_eq!(
            unresponsive_daemon_pid(7878, None, Some(&lock(56132, 7879, true))),
            None
        );
        assert_eq!(
            unresponsive_daemon_pid(7878, None, Some(&lock(56132, 7878, false))),
            None
        );
        assert_eq!(
            unresponsive_daemon_pid(
                7878,
                Some(&owner(9, "node")),
                Some(&lock(56132, 7878, true))
            ),
            None
        );
    }

    #[tokio::test]
    async fn a_silent_listener_the_lock_names_is_reported_unresponsive_not_as_a_stranger() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let deaf = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        let result = probe_daemon(&ProbeOptions {
            url: Some(format!("ws://127.0.0.1:{port}")),
            info_timeout_ms: Some(700),
            lock_holder: Some(LockHolder {
                pid: i64::from(std::process::id()),
                port,
                alive: true,
            }),
            ..Default::default()
        })
        .await
        .expect("probe");
        deaf.abort();
        match result {
            ProbeResult::Failed {
                kind,
                reason,
                conflict,
                ..
            } => {
                assert_eq!(kind, DaemonErrorKind::Unresponsive);
                assert!(!reason.contains("not a CADRE daemon"), "{reason}");
                assert!(reason.contains("not responding"), "{reason}");
                assert_eq!(conflict.map(|c| c.pid), Some(i64::from(std::process::id())));
            }
            other => panic!("expected an unresponsive daemon, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_listener_that_never_speaks_is_a_port_conflict_and_not_a_stopped_daemon() {
        // The §7.7 case, and the reason P2 exists: accepting TCP is not evidence of a daemon.
        // `resolve_conflict` stays off so the assertion is about the classification rather than
        // about whether this machine has PowerShell or lsof.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let deaf = tokio::spawn(async move {
            // Hold every connection open and say nothing.
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        let result = probe_daemon(&ProbeOptions {
            url: Some(format!("ws://127.0.0.1:{port}")),
            info_timeout_ms: Some(700),
            ..Default::default()
        })
        .await
        .expect("probe");
        deaf.abort();
        match result {
            ProbeResult::Failed { kind, reason, .. } => {
                assert_eq!(kind, DaemonErrorKind::PortInUse);
                assert!(reason.contains(&port.to_string()), "{reason}");
                assert!(reason.contains("not a CADRE daemon"), "{reason}");
            }
            other => panic!("expected a port conflict, got {other:?}"),
        }
    }
}
