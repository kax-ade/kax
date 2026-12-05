//! The one rule the generated [`SessionSpawnSource`] needs beside its values: which of them mean
//! "a script or an agent started this". Here rather than in each consumer so the locators and the
//! daemon cannot disagree about it (issue #977).

use crate::generated::SessionSpawnSource;

impl SessionSpawnSource {
    /// Non-interactive by definition: `claude -p` / an Agent SDK job, `codex exec` / Codex as an
    /// MCP server, or headless Antigravity (`agy -p`, external `agy acp`). Everything else —
    /// CADRE's own sessions included, and any value this build does not know — is **not**, because
    /// hiding something that cannot be classified is the failure this must never produce.
    #[must_use]
    pub fn is_automated(&self) -> bool {
        matches!(
            self,
            Self::ClaudeSdk | Self::CodexExec | Self::GeminiHeadless
        )
    }
}

#[cfg(test)]
mod tests {
    use super::SessionSpawnSource;

    #[test]
    fn only_the_non_interactive_sources_are_automated() {
        assert!(SessionSpawnSource::ClaudeSdk.is_automated());
        assert!(SessionSpawnSource::CodexExec.is_automated());
        assert!(SessionSpawnSource::GeminiHeadless.is_automated());
        for interactive in [
            SessionSpawnSource::Cadre,
            SessionSpawnSource::ClaudeCli,
            SessionSpawnSource::ClaudeDesktop,
            SessionSpawnSource::CodexCli,
            SessionSpawnSource::CodexDesktop,
            SessionSpawnSource::GeminiCli,
            SessionSpawnSource::GeminiDesktop,
            SessionSpawnSource::Other,
            SessionSpawnSource::from("from-a-newer-daemon".to_owned()),
        ] {
            assert!(
                !interactive.is_automated(),
                "{interactive:?} must stay visible"
            );
        }
    }
}
