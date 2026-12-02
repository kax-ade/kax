//! Environment isolation for vendor-native account homes. Preserve ordinary process settings and
//! sandbox restrictions; remove only provider credential, endpoint and cloud-auth selectors.

use std::collections::BTreeMap;

use cadre_protocol::generated::Vendor;

#[must_use]
pub fn is_auth_variable(vendor: Vendor, key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    match vendor {
        Vendor::Claude => {
            key.starts_with("ANTHROPIC_")
                || key.starts_with("CLAUDE_CODE_OAUTH_")
                || key.starts_with("CLAUDE_CODE_USE_")
                || matches!(
                    key.as_str(),
                    "CLAUDE_CONFIG_DIR"
                        | "CLAUDE_CODE_API_KEY_HELPER"
                        | "CLAUDE_CODE_AUTH_TOKEN"
                        | "CLAUDE_CODE_SESSION_ACCESS_TOKEN"
                )
        }
        Vendor::Codex => {
            key.starts_with("OPENAI_")
                || key.starts_with("CODEX_AUTH_")
                || matches!(key.as_str(), "CODEX_HOME" | "CODEX_API_KEY")
        }
        Vendor::Gemini => {
            key.starts_with("GEMINI_")
                || key.starts_with("GOOGLE_")
                || key.starts_with("ANTIGRAVITY_")
                || key.starts_with("CLOUDCODE_")
        }
    }
}

#[must_use]
pub fn without_auth(
    vendor: Vendor,
    inherited: BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    inherited
        .into_iter()
        .filter(|(key, _)| !is_auth_variable(vendor, key))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_auth_case_insensitively_and_keeps_sandbox_and_platform_settings() {
        let input = BTreeMap::from([
            ("PATH".into(), "path".into()),
            ("HOME".into(), "home".into()),
            ("CODEX_SANDBOX_NETWORK_DISABLED".into(), "1".into()),
            ("OpenAI_Api_Key".into(), "secret".into()),
            ("CODEX_HOME".into(), "other-account".into()),
        ]);
        let codex = without_auth(Vendor::Codex, input);
        assert_eq!(codex.len(), 3);
        assert!(codex.contains_key("CODEX_SANDBOX_NETWORK_DISABLED"));
        for key in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_PROFILE",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_USE_BEDROCK",
            "Claude_Config_Dir",
        ] {
            assert!(is_auth_variable(Vendor::Claude, key), "{key}");
        }
        for key in [
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GOOGLE_GEMINI_BASE_URL",
            "ANTIGRAVITY_ACCOUNT",
            "CLOUDCODE_ENDPOINT",
        ] {
            assert!(is_auth_variable(Vendor::Gemini, key), "{key}");
        }
        assert!(!is_auth_variable(Vendor::Claude, "CLAUDE_CODE_BUBBLEWRAP"));
    }
}
