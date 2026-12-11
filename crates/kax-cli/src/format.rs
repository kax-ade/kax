//! Human copy for §7.9 — a port of `cli.ts`'s `formatDaemonStatus`.
//!
//! `daemon.info.result` is the sole source of every fact printed here (§7.2). Nothing in this file
//! reads a file, dials a socket or asks the OS: it turns one answer into lines, which is what makes
//! the interesting states — a vendor missing with its reason, protocol skew, a stale lock —
//! testable at all. An end-to-end `status` call cannot arrange them on a real machine.

use crate::control::DaemonStatus;

#[must_use]
pub fn format_daemon_status(status: &DaemonStatus) -> Vec<String> {
    match status {
        DaemonStatus::Stopped { url, can_start, .. } => vec![
            format!("stopped  {url}  (nothing is listening)"),
            if *can_start {
                "start one with `kax daemon start`".to_string()
            } else {
                // Unreachable today and kept for the shape: the TypeScript reaches it when the
                // *engine bundle* is missing, and a single static binary has no separate artifact
                // to lose. If `canStart` ever becomes false here it will be because this executable
                // could not name itself, which is what the copy now says.
                "this kax executable could not locate itself — reinstall KAX".to_string()
            },
        ],
        DaemonStatus::Starting { url, pid } => vec![
            format!(
                "starting  {url}{}",
                pid.map_or_else(String::new, |pid| format!("  pid {pid}"))
            ),
            "it has not answered yet; re-run `kax daemon status`, or `kax daemon logs` to see why"
                .to_string(),
        ],
        DaemonStatus::Failed { url, reason, .. } => vec![format!("failed  {url}  {reason}")],
        DaemonStatus::Running {
            info,
            nonce_matches_lock,
            skew,
            ..
        } => {
            let origin = match info.started_by {
                kax_protocol::generated::DaemonInfoResultStartedBy::Foreground => format!(
                    "started from a terminal (`kax up`, pid {}) — stop it there",
                    info.pid
                ),
                other => format!("started by the {}", crate::control::started_by_label(other)),
            };
            let mut lines = vec![
                format!(
                    "running  {}  pid {}  port {}",
                    info.url, info.pid, info.port
                ),
                format!("  origin     {origin}"),
                // `kaxVersion` is the *running daemon's* version — this line describes a daemon,
                // so it is labelled `kaxd`. `node` is appended only when there is a Node to name:
                // it reports the interpreter the daemon spawns Node-based adapters with, and this
                // one spawns native executables, so printing the sentinel would state a fact about
                // a runtime that is not involved.
                {
                    let mut versions = format!(
                        "  versions   kaxd {}  protocol {}",
                        info.kax_version, info.protocol_version
                    );
                    // A *prefix* test, not equality: a daemon started before this fix is still
                    // answering `none (rust kaxd <version>)`, and this CLI talks to whatever is
                    // listening. Requiring the bare sentinel would reprint that smuggled version
                    // beside the `kaxd` segment that now states it properly. No Node version
                    // begins with `none`, so nothing real is suppressed.
                    if !info
                        .node_version
                        .starts_with(kax_protocol::DAEMON_NODE_VERSION_NONE)
                    {
                        versions.push_str(&format!("  node {}", info.node_version));
                    }
                    versions
                },
            ];
            // #451, and it goes directly under `versions` because it is the correction to it: the
            // line above reads `kaxd 0.1.0  protocol 0.1.0` for *every* build ever made, so a
            // human asking "is this daemon old enough to be missing my feature?" had nothing here
            // to read. This is the answer, and `git log <sha>` checks it.
            //
            // **Omitted, never a placeholder, when the daemon names no revision.** That happens for
            // a daemon older than this field and for a release built from a source tarball, and in
            // both cases the truthful statement is silence — `build      unknown` would invite a
            // comparison against a word that means no comparison is possible.
            if let Some(build) = info.build.as_ref() {
                lines.push(format!(
                    "  build      {}  {}",
                    build.commit, build.committed_at
                ));
            }
            lines.extend([
                format!("  state dir  {}", info.state_dir),
                format!("  log        {}", info.log_file),
                format!(
                    "  vendors    {}",
                    if info.capabilities.is_empty() {
                        "(none)".to_string()
                    } else {
                        info.capabilities
                            .iter()
                            .map(vendor_label)
                            .collect::<Vec<_>>()
                            .join(", ")
                    }
                ),
            ]);
            // The vendors KAX supports here and cannot launch, each with the resolver's own
            // sentence — which names the executable it looked for and the two ways to fix it. This
            // line exists because its absence was actively misleading: `vendors` used to list the
            // registered adapters, so a machine with no agent CLI installed read `claude, codex`
            // and sent the reader elsewhere.
            for entry in info.unavailable.iter().flatten() {
                lines.push(format!(
                    "  missing    {} — {}",
                    vendor_label(&entry.vendor),
                    entry.reason
                ));
            }
            lines.push(format!(
                "  bindings   {}",
                if info.bindings.is_empty() {
                    "(none)".to_string()
                } else {
                    info.bindings
                        .iter()
                        .map(|b| format!("{}@{}", b.machine_id, b.relay_url))
                        .collect::<Vec<_>>()
                        .join(", ")
                }
            ));
            // Keys an uplink refused to seal to (issue #924). One line each, already free of key
            // material; printed here because `daemon status` is the owner's local view.
            for alert in info
                .bindings
                .iter()
                .flat_map(|b| b.trust_alerts.iter().flatten())
            {
                lines.push(format!("  refused    {alert}"));
            }
            // An uplink that cannot re-read its owner and share list: connected, but a revocation
            // made meanwhile does not take effect until this clears.
            for (binding, error) in info
                .bindings
                .iter()
                .filter_map(|b| b.relay_refresh_error.as_ref().map(|error| (b, error)))
            {
                lines.push(format!(
                    "  warning    {} cannot refresh its owner and share list: {error}",
                    binding.machine_id
                ));
            }
            // A relay that does not stamp who sent a frame (#1005): no frame it forwards that
            // way is served, and this is the only place the owner is told why.
            for (binding, warning) in info
                .bindings
                .iter()
                .filter_map(|b| b.relay_sender_warning.as_ref().map(|warning| (b, warning)))
            {
                lines.push(format!("  warning    {} {warning}", binding.machine_id));
            }
            if let Some(skew) = skew {
                let label = if skew.compatible {
                    "warning"
                } else {
                    "refusing"
                };
                lines.push(format!(
                    "  {label:<11}this daemon speaks protocol {}; this build expects {} — restart it to match{}",
                    skew.actual,
                    skew.expected,
                    if skew.compatible { "" } else { " (versioned clients are refused until you do)" }
                ));
            }
            if !nonce_matches_lock {
                lines.push(
                    "  warning    daemon.lock records a different boot; the lock may be stale"
                        .to_string(),
                );
            }
            lines
        }
    }
}

fn vendor_label(vendor: &kax_protocol::generated::Vendor) -> String {
    // Through serde rather than a hand-written match, so the printed spelling is by construction
    // the one on the wire; a second table here is a second thing that can drift.
    serde_json::to_value(vendor)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| format!("{vendor:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::DaemonStatus;
    use crate::probe::Skew;
    use kax_protocol::generated::{
        DaemonBindingInfo, DaemonInfoResult, DaemonInfoResultStartedBy, Vendor, VendorUnavailable,
    };

    fn info() -> DaemonInfoResult {
        DaemonInfoResult {
            adapters: None,
            models: None,
            bindings: Vec::new(),
            machine_id: None,
            // Absent, matching the fixture's stated compatibility case: a daemon older than the
            // field says nothing, and a reader must render that as unknown rather than as zero.
            active_sessions: None,
            // Absent by default: the fixture stands for the compatibility case (a daemon older
            // than #451, or one built outside a checkout), and the tests that care set it.
            build: None,
            kax_version: "0.0.0".into(),
            capabilities: Vec::new(),
            log_file: "/s/logs/daemon.log".into(),
            node_version: kax_protocol::DAEMON_NODE_VERSION_NONE.into(),
            nonce: "n".into(),
            path_style: None,
            pid: 4242,
            port: 7878,
            protocol_version: "0.1.0".into(),
            started_at: "2026-08-16T00:00:00.000Z".into(),
            started_by: DaemonInfoResultStartedBy::Foreground,
            state_dir: "/s".into(),
            r#type: DaemonInfoResult::TYPE.into(),
            unavailable: None,
            url: "ws://127.0.0.1:7878".into(),
        }
    }

    fn running(info: DaemonInfoResult) -> DaemonStatus {
        DaemonStatus::Running {
            url: info.url.clone(),
            info: Box::new(info),
            can_stop: false,
            nonce_matches_lock: true,
            token: None,
            skew: None,
        }
    }

    #[test]
    fn a_stopped_daemon_is_told_what_to_do_next() {
        let text = format_daemon_status(&DaemonStatus::Stopped {
            url: "ws://127.0.0.1:7878".into(),
            can_start: true,
            unclean_exit: false,
        })
        .join("\n");
        assert!(text.contains("stopped"), "{text}");
        assert!(text.contains("kax daemon start"), "{text}");
    }

    #[test]
    fn a_foreground_daemon_names_the_terminal_that_owns_it_rather_than_offering_stop() {
        // The origin line is the copy a user acts on: `kax daemon stop` works, but the honest
        // instruction for a daemon someone is watching in another window is to go there.
        let text = format_daemon_status(&running(info())).join("\n");
        assert!(text.contains("pid 4242"), "{text}");
        assert!(text.contains("port 7878"), "{text}");
        assert!(text.contains("started from a terminal"), "{text}");
        assert!(text.contains("/s/logs/daemon.log"), "{text}");
        assert!(text.contains("vendors    (none)"), "{text}");
    }

    #[test]
    fn the_versions_line_names_kaxd_and_says_nothing_about_a_node_that_is_not_there() {
        // The bug this pins: `kaxVersion` *is* the running daemon's version, but the line labelled
        // it `kax` and then printed `node none (rust kaxd 0.0.0)` — kaxd's version smuggled
        // into the Node field, so the only place the daemon's version appeared under its own name
        // was inside a parenthetical about a runtime it does not use.
        let text = format_daemon_status(&running(info())).join("\n");
        assert!(
            text.contains("versions   kaxd 0.0.0  protocol 0.1.0"),
            "{text}"
        );
        assert!(
            !text.contains("node"),
            "a daemon with no Node must not print a node version: {text}"
        );
        assert!(!text.contains("rust kaxd"), "{text}");
    }

    /// #451: the revision, which is the only line here that differs between two builds.
    ///
    /// `versions` above is `kaxd 0.1.0  protocol 0.1.0` for *every* build ever made, so a human
    /// diagnosing "the daemon does not have my feature" had nothing to read. This is the line that
    /// answers it, and it is the same fact the desktop app compares against its own build.
    #[test]
    fn the_revision_the_daemon_was_built_from_is_printed_when_it_knows_one() {
        let mut info = info();
        info.build = Some(kax_protocol::generated::DaemonBuild {
            commit: "14a58b12".into(),
            committed_at: "2026-08-27T02:27:20+08:00".into(),
        });
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains("build      14a58b12  2026-08-27T02:27:20+08:00"),
            "{text}"
        );
    }

    /// Absence is silence, never a placeholder.
    ///
    /// A daemon older than #451 omits the field, and so does a release built from a source tarball
    /// with no git to ask. Printing `build      unknown` would invite the reader to compare against
    /// a word that means "no comparison is possible".
    #[test]
    fn a_daemon_that_names_no_revision_gets_no_build_line() {
        let text = format_daemon_status(&running(info())).join("\n");
        assert!(!text.contains("build"), "{text}");
    }

    #[test]
    fn a_daemon_still_running_the_pre_fix_build_gets_its_smuggled_version_hidden_too() {
        // This CLI talks to whatever daemon is listening, including one started before the fix,
        // which answers `none (rust kaxd 0.0.0)`. Suppressing only the bare sentinel would print
        // that version twice — once as `kaxd`, once inside a Node field it was never about.
        let mut info = info();
        info.node_version = "none (rust kaxd 0.0.0)".into();
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains("versions   kaxd 0.0.0  protocol 0.1.0"),
            "{text}"
        );
        assert!(!text.contains("node"), "{text}");
        assert!(!text.contains("rust kaxd"), "{text}");
    }

    #[test]
    fn a_daemon_that_does_spawn_node_still_reports_which_node() {
        // The field is not dead: it means "the Node this daemon spawns Node-based adapters with",
        // and a daemon that has one still says so.
        let mut info = info();
        info.node_version = "v22.14.0".into();
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains("versions   kaxd 0.0.0  protocol 0.1.0  node v22.14.0"),
            "{text}"
        );
    }

    #[test]
    fn a_vendor_this_machine_cannot_launch_is_reported_as_missing_with_the_resolvers_reason() {
        // The line a teammate reads when a spawn fails. It used to print the *registered adapters*
        // — `vendors claude, codex` on a machine with neither CLI installed — which tells the
        // reader the vendor is fine and sends them looking elsewhere.
        let mut info = info();
        info.capabilities = vec![Vendor::Claude];
        info.unavailable = Some(vec![VendorUnavailable {
            vendor: Vendor::Codex,
            reason: "Codex CLI was not found on PATH (looked for codex). Install Codex, or set KAX_CODEX_PATH.".into(),
        }]);
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(text.contains("vendors    claude"), "{text}");
        assert!(text.contains("missing    codex"), "{text}");
        assert!(text.contains("KAX_CODEX_PATH"), "{text}");
    }

    #[test]
    fn protocol_skew_says_whether_real_clients_are_refused_not_merely_that_it_differs() {
        let incompatible = DaemonStatus::Running {
            url: "ws://127.0.0.1:7878".into(),
            info: Box::new(info()),
            can_stop: false,
            nonce_matches_lock: true,
            token: None,
            skew: Some(Skew {
                expected: "0.2.0".into(),
                actual: "0.1.0".into(),
                compatible: false,
            }),
        };
        let text = format_daemon_status(&incompatible).join("\n");
        assert!(text.contains("refusing"), "{text}");
        assert!(text.contains("versioned clients are refused"), "{text}");

        let compatible = DaemonStatus::Running {
            url: "ws://127.0.0.1:7878".into(),
            info: Box::new(info()),
            can_stop: false,
            nonce_matches_lock: true,
            token: None,
            skew: Some(Skew {
                expected: "0.1.1".into(),
                actual: "0.1.0".into(),
                compatible: true,
            }),
        };
        let text = format_daemon_status(&compatible).join("\n");
        assert!(text.contains("warning"), "{text}");
        assert!(!text.contains("versioned clients are refused"), "{text}");
    }

    #[test]
    fn a_lock_recording_a_different_boot_is_warned_about_rather_than_hidden() {
        let stale = DaemonStatus::Running {
            url: "ws://127.0.0.1:7878".into(),
            info: Box::new(info()),
            can_stop: false,
            nonce_matches_lock: false,
            token: None,
            skew: None,
        };
        assert!(format_daemon_status(&stale)
            .join("\n")
            .contains("lock may be stale"));
    }

    #[test]
    fn a_bindings_trust_alerts_are_printed() {
        let mut info = info();
        info.bindings = vec![DaemonBindingInfo {
            binding_id: "b1".into(),
            machine_id: "m1".into(),
            relay_url: "https://relay.example".into(),
            workspace_id: None,
            trust_mode: None,
            trust_alerts: Some(vec!["relay: refusing to seal to a sharee device key".into()]),
            relay_refresh_error: None,
            relay_sender_warning: None,
        }];
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains("refused    relay: refusing to seal to a sharee device key"),
            "{text}"
        );
    }

    #[test]
    fn a_bindings_relay_refresh_error_is_printed() {
        let mut info = info();
        info.bindings = vec![DaemonBindingInfo {
            binding_id: "b1".into(),
            machine_id: "m1".into(),
            relay_url: "https://relay.example".into(),
            workspace_id: None,
            trust_mode: None,
            trust_alerts: None,
            relay_refresh_error: Some("relay GET /machines/:id/owner failed: 401".into()),
            relay_sender_warning: None,
        }];
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains(
                "warning    m1 cannot refresh its owner and share list: relay GET /machines/:id/owner failed: 401"
            ),
            "{text}"
        );
    }

    /// #1005: a relay that forwards unstamped frames is named, with what to do about it.
    #[test]
    fn a_bindings_relay_sender_warning_is_printed() {
        let mut info = info();
        info.bindings = vec![DaemonBindingInfo {
            binding_id: "b1".into(),
            machine_id: "m1".into(),
            relay_url: "https://relay.example".into(),
            workspace_id: None,
            trust_mode: None,
            trust_alerts: None,
            relay_refresh_error: None,
            relay_sender_warning: Some(kax_forwarder::UNSTAMPED_SENDER_WARNING.into()),
        }];
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains(
                "warning    m1 this relay does not identify senders; remote commands are refused — upgrade the relay"
            ),
            "{text}"
        );
    }

    #[test]
    fn bindings_are_printed_as_machine_at_relay() {
        let mut info = info();
        info.bindings = vec![DaemonBindingInfo {
            binding_id: "b1".into(),
            machine_id: "m1".into(),
            relay_url: "https://relay.example".into(),
            workspace_id: None,
            trust_mode: None,
            trust_alerts: None,
            relay_refresh_error: None,
            relay_sender_warning: None,
        }];
        let text = format_daemon_status(&running(info)).join("\n");
        assert!(
            text.contains("bindings   m1@https://relay.example"),
            "{text}"
        );
    }
}
