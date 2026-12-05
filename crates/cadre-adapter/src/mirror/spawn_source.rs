//! What started a discovered session, read from the vendor's own transcript metadata.
//!
//! Issue #977: a machine that runs `claude -p` reviews and `codex exec` jobs all day mirrors every
//! one of them, and they bury the conversations people had. The locators classify each transcript
//! here, from fields the vendor writes for exactly this purpose, so the daemon can mark the
//! non-interactive ones and a client can hide them by default.
//!
//! Observed on a real machine (2026-09-26, metadata only):
//!
//! - **Claude Code** stamps `entrypoint` on every record: 100 of 106 top-level transcripts said
//!   `sdk-cli` (all of them agent jobs or `claude -p`), 6 said `cli` (people at the terminal UI).
//!   CADRE's own Claude sessions carry `CLAUDE_CODE_ENTRYPOINT=sdk-rs` (`CADRE_ENTRYPOINT` in
//!   `packages/claude-host/src/session.mjs`, the value the deleted Rust driver also stamped), which
//!   is why the SDK rule is a **list** and not an `sdk-` prefix: the prefix would hide CADRE's own.
//! - **Codex** writes `originator` and `source` in `session_meta`: 332 of 333 rollouts were
//!   `codex_exec` / `exec`, one was `codex-tui` / `cli`. `codex resume` hides `exec` and `mcp`
//!   unless asked with `--include-non-interactive`; this agrees with it.
//!
//! **Unknown is never automated.** A value this does not recognise is [`SessionSpawnSource::Other`]
//! with the raw word kept, and a missing field is no answer at all; neither hides anything.

use cadre_protocol::generated::SessionSpawnSource;

/// A classification and the raw vendor word it came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpawnOrigin {
    pub source: SessionSpawnSource,
    /// The vendor's own value, for display. Never branched on.
    pub detail: Option<String>,
}

impl SpawnOrigin {
    /// Started by a script or an agent rather than a person at a prompt.
    ///
    /// [`SessionSpawnSource::is_automated`]: only the two sources whose *definition* is
    /// non-interactive. `cadre` is deliberately not one — a person drives those through CADRE.
    #[must_use]
    pub fn is_automated(&self) -> bool {
        self.source.is_automated()
    }
}

/// The detail is display text off a file anyone can write; keep it one short line.
///
/// Sanitised **before** the emptiness check, and that order is load-bearing: the wire refuses an
/// empty `spawnSourceDetail` (`min(1)`), and a client that meets one rejects the whole
/// `session.list.result` it arrived in — so a transcript whose entrypoint was nothing but control
/// characters must yield no detail, not `Some("")`. (Raised by an independent review.)
fn detail(raw: &str) -> Option<String> {
    let clean: String = raw.chars().filter(|c| !c.is_control()).collect();
    let clean: String = clean.trim().chars().take(64).collect();
    (!clean.is_empty()).then_some(clean)
}

/// Claude Code's `entrypoint`. `None` when the record carries none.
#[must_use]
pub fn claude_spawn_origin(entrypoint: Option<&str>) -> Option<SpawnOrigin> {
    let raw = entrypoint.map(str::trim).filter(|e| !e.is_empty())?;
    let source = match raw {
        // CADRE's own host (`CADRE_ENTRYPOINT` in `packages/claude-host/src/session.mjs`).
        "sdk-rs" => SessionSpawnSource::Cadre,
        "cli" => SessionSpawnSource::ClaudeCli,
        // `claude -p` / `--print`, and any stream-json host that is not us; the vendor's
        // TypeScript and Python Agent SDKs.
        "sdk-cli" | "sdk-ts" | "sdk-py" => SessionSpawnSource::ClaudeSdk,
        // The desktop app and the IDE extensions host the same interactive session.
        "claude-desktop" | "claude-vscode" | "claude-jetbrains" | "desktop" => {
            SessionSpawnSource::ClaudeDesktop
        }
        _ => SessionSpawnSource::Other,
    };
    Some(SpawnOrigin {
        // CADRE's own host says `sdk-rs`, which names no person; a client renders a `cadre`
        // detail as "Started in CADRE by <detail>", so the vendor word must not travel as one.
        detail: (source != SessionSpawnSource::Cadre)
            .then(|| detail(raw))
            .flatten(),
        source,
    })
}

/// Codex's `session_meta` `originator` and `source`. `source` may be an object (a `spawn_agent`
/// child's `{"subagent": …}`), in which case the originator decides.
#[must_use]
pub fn codex_spawn_origin(
    originator: Option<&str>,
    source: Option<&serde_json::Value>,
) -> Option<SpawnOrigin> {
    let originator = originator.map(str::trim).filter(|o| !o.is_empty());
    let source_word = source
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    // CADRE's app-server client names itself `cadre` (`codex_app_server::adapter`), and that wins
    // over the transport: a CADRE session is CADRE's whatever `source` the server stamped.
    if originator == Some("cadre") {
        // No detail: a `cadre` detail is read as *who* started it, and the transport word
        // (`vscode`) is not a person. Only a fresh spawn knows the owner.
        return Some(SpawnOrigin {
            source: SessionSpawnSource::Cadre,
            detail: None,
        });
    }
    let by_source = source_word.map(|word| match word {
        "exec" | "mcp" => SessionSpawnSource::CodexExec,
        "cli" => SessionSpawnSource::CodexCli,
        "vscode" => SessionSpawnSource::CodexDesktop,
        _ => SessionSpawnSource::Other,
    });
    let by_originator = originator.map(|word| match word {
        "codex_exec" => SessionSpawnSource::CodexExec,
        "codex-tui" | "codex_cli_rs" => SessionSpawnSource::CodexCli,
        "codex_vscode" | "Codex Desktop" | "codex_desktop" => SessionSpawnSource::CodexDesktop,
        _ => SessionSpawnSource::Other,
    });
    // `source` is the field `codex resume` itself filters on, so a recognised one decides; the
    // originator only fills in when `source` is absent, an object, or a word this build lacks.
    let source = match (by_source, by_originator) {
        (Some(s), _) if s != SessionSpawnSource::Other => s,
        (_, Some(o)) if o != SessionSpawnSource::Other => o,
        (Some(s), _) => s,
        (None, Some(o)) => o,
        (None, None) => return None,
    };
    // Each word sanitised on its own before they are joined, so two words that are nothing but
    // control characters leave no detail rather than a lone separator.
    let raw = match (originator.and_then(detail), source_word.and_then(detail)) {
        (Some(o), Some(s)) => format!("{o} · {s}"),
        (Some(o), None) => o,
        (None, Some(s)) => s,
        (None, None) => String::new(),
    };
    Some(SpawnOrigin {
        source,
        detail: detail(&raw),
    })
}

/// Antigravity (`gemini`) spawn origin, derived from whether the transcript lives under the CLI
/// data directory (`antigravity-cli`) vs the IDE data directory (`antigravity`), and whether the
/// conversation's root id appears in `<data_dir>/history.jsonl`.
///
/// Observed on real machines (2026-12-05):
/// - **Antigravity CLI interactive (`agy`)** appends `{ conversationId, ... }` to `history.jsonl`
///   whenever a person submits a prompt in the TUI. Subagents spawned during that session carry
///   `parent_conversation_id` and inherit their root conversation's origin.
/// - **Antigravity CLI headless (`agy -p` / `--print`, external `agy acp`)** writes
///   `brain/<uuid>/.system_generated/logs/transcript.jsonl` and `conversation_summaries.db`
///   without writing to `history.jsonl`.
/// - **Antigravity IDE (`~/.gemini/antigravity`)** does not use `history.jsonl`; its sessions are
///   interactive desktop/IDE conversations and are never hidden.
/// - **`root_in_history == None`** means `history.jsonl` could not be read (error or size ceiling):
///   fail open (`None`) so unreadable metadata never hides a conversation.
#[must_use]
pub fn gemini_spawn_origin(in_cli_dir: bool, root_in_history: Option<bool>) -> Option<SpawnOrigin> {
    if !in_cli_dir {
        return Some(SpawnOrigin {
            source: SessionSpawnSource::GeminiDesktop,
            detail: Some("antigravity".into()),
        });
    }
    match root_in_history? {
        true => Some(SpawnOrigin {
            source: SessionSpawnSource::GeminiCli,
            detail: Some("cli".into()),
        }),
        false => Some(SpawnOrigin {
            source: SessionSpawnSource::GeminiHeadless,
            detail: Some("headless".into()),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn claude(entry: &str) -> SessionSpawnSource {
        claude_spawn_origin(Some(entry)).unwrap().source
    }
    fn codex(originator: Option<&str>, source: Option<serde_json::Value>) -> SessionSpawnSource {
        codex_spawn_origin(originator, source.as_ref())
            .unwrap()
            .source
    }

    #[test]
    fn claude_entrypoints_map_one_value_each() {
        assert_eq!(claude("cli"), SessionSpawnSource::ClaudeCli);
        assert_eq!(claude("sdk-cli"), SessionSpawnSource::ClaudeSdk);
        assert_eq!(claude("sdk-ts"), SessionSpawnSource::ClaudeSdk);
        assert_eq!(claude("sdk-py"), SessionSpawnSource::ClaudeSdk);
        assert_eq!(claude("sdk-rs"), SessionSpawnSource::Cadre);
        assert_eq!(claude("claude-desktop"), SessionSpawnSource::ClaudeDesktop);
        assert_eq!(claude("claude-vscode"), SessionSpawnSource::ClaudeDesktop);
        assert_eq!(claude("something-new"), SessionSpawnSource::Other);
    }

    /// The trap the list exists for: CADRE's own host is `sdk-rs`, which an `sdk-` prefix rule
    /// would have hidden.
    #[test]
    fn cadres_own_sdk_host_is_not_automated() {
        assert!(!claude_spawn_origin(Some("sdk-rs")).unwrap().is_automated());
    }

    #[test]
    fn missing_metadata_is_no_answer_and_unknown_is_not_hidden() {
        assert_eq!(claude_spawn_origin(None), None);
        assert_eq!(claude_spawn_origin(Some("  ")), None);
        assert_eq!(codex_spawn_origin(None, None), None);
        let other = claude_spawn_origin(Some("weird")).unwrap();
        assert!(!other.is_automated());
        assert_eq!(other.detail.as_deref(), Some("weird"));
    }

    #[test]
    fn codex_sources_map_one_value_each() {
        assert_eq!(
            codex(Some("codex_exec"), Some(json!("exec"))),
            SessionSpawnSource::CodexExec
        );
        assert_eq!(
            codex(Some("codex_cli_rs"), Some(json!("mcp"))),
            SessionSpawnSource::CodexExec
        );
        assert_eq!(
            codex(Some("codex-tui"), Some(json!("cli"))),
            SessionSpawnSource::CodexCli
        );
        assert_eq!(
            codex(Some("codex_vscode"), Some(json!("vscode"))),
            SessionSpawnSource::CodexDesktop
        );
        assert_eq!(
            codex(Some("cadre"), Some(json!("exec"))),
            SessionSpawnSource::Cadre
        );
        assert_eq!(
            codex(Some("cadre"), Some(json!("vscode"))),
            SessionSpawnSource::Cadre
        );
        assert_eq!(
            codex(None, Some(json!("brand-new"))),
            SessionSpawnSource::Other
        );
    }

    #[test]
    fn a_codex_subagent_is_classified_by_its_originator() {
        let child = Some(json!({"subagent": {"thread_spawn": {"parent_thread_id": "p"}}}));
        assert_eq!(
            codex(Some("codex_exec"), child.clone()),
            SessionSpawnSource::CodexExec
        );
        assert_eq!(
            codex(Some("codex-tui"), child),
            SessionSpawnSource::CodexCli
        );
    }

    #[test]
    fn detail_is_the_raw_words_bounded() {
        let found = codex_spawn_origin(Some("codex_exec"), Some(&json!("exec"))).unwrap();
        assert_eq!(found.detail.as_deref(), Some("codex_exec · exec"));
        let long = "x".repeat(500);
        let found = claude_spawn_origin(Some(&long)).unwrap();
        assert_eq!(found.detail.unwrap().len(), 64);
        let found = claude_spawn_origin(Some("a\u{7}b")).unwrap();
        assert_eq!(found.detail.as_deref(), Some("ab"));
        // Nothing left once sanitised is no detail at all - never the empty string the wire refuses.
        let found = claude_spawn_origin(Some("\u{7}\u{1b}")).unwrap();
        assert_eq!(found.detail, None);
        let found = codex_spawn_origin(Some("\u{7}"), Some(&json!("\u{1b}"))).unwrap();
        assert_eq!(found.detail, None);
    }

    /// A `cadre` detail is rendered as *who* started it, so discovery - which never knows - sends
    /// none rather than a vendor word ("Started in CADRE by sdk-rs").
    #[test]
    fn a_discovered_cadre_session_carries_no_detail() {
        assert_eq!(claude_spawn_origin(Some("sdk-rs")).unwrap().detail, None);
        assert_eq!(
            codex_spawn_origin(Some("cadre"), Some(&json!("vscode")))
                .unwrap()
                .detail,
            None
        );
    }

    #[test]
    fn gemini_origins_distinguish_interactive_cli_ide_headless_and_unreadable() {
        let cli = gemini_spawn_origin(true, Some(true)).unwrap();
        assert_eq!(cli.source, SessionSpawnSource::GeminiCli);
        assert!(!cli.is_automated());

        let headless = gemini_spawn_origin(true, Some(false)).unwrap();
        assert_eq!(headless.source, SessionSpawnSource::GeminiHeadless);
        assert!(headless.is_automated());

        let ide = gemini_spawn_origin(false, None).unwrap();
        assert_eq!(ide.source, SessionSpawnSource::GeminiDesktop);
        assert!(!ide.is_automated());

        // Unreadable history.jsonl in antigravity-cli fails open rather than hiding anything.
        assert_eq!(gemini_spawn_origin(true, None), None);
    }
}
