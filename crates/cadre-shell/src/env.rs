//! The environment allowlist's **stated intent**, made machine-checkable.
//!
//! # Why this module exists at all
//!
//! `cadre_adapter::SHELL_ENV_ALLOWLIST` is the list that executes. Its intent lives entirely in a
//! doc comment: *"every `CADRE_*`"*, *"`*_API_KEY`, `*_TOKEN`, `SSH_AUTH_SOCK`, `AWS_*`, and
//! everything else not named below, by construction rather than by enumeration"*. Prose does not
//! run, and the one thing that can go wrong with an allowlist is somebody adding a name to it —
//! at which point the prose is still true and the list is not.
//!
//! So the intent is written down twice: once as prose, for a reader, and once here as
//! [`allowlist_violations`], for the test suite. The rule set is deliberately expressed as
//! *patterns a forwarded name may not match*, which is the only form in which "and everything else
//! not named below" can be checked — a positive list would just be the allowlist again, and two
//! copies of a list is not a check.
//!
//! # What was found doing this, stated as a gap in the prose rather than in the behaviour
//!
//! The list is an allowlist, so **no name is forwarded that is not on it**, and that property is
//! not in question. What the audit turned up is that the *prose* under-describes its own reach:
//!
//! - It names `NODE_OPTIONS` and `NODE_PATH` as the code-execution hazard, which was true when the
//!   daemon was Node. The identical hazard for every *other* interpreter a shell can start —
//!   `PYTHONPATH`, `PERL5LIB`, `RUBYOPT`, `GEM_PATH` — is not named anywhere, and neither is the
//!   dynamic loader (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`), which is the same
//!   defect one layer below the interpreter and does not need an interpreter at all.
//! - `CADRE_APPROVAL_TOKEN` is covered by "every `CADRE_*`" and named by neither the TypeScript's
//!   list nor its prose. `cadre_adapter`'s port added the sentence; this module adds the assertion.
//!
//! Both are recorded below as rules, so the day somebody adds `LD_LIBRARY_PATH` "because a curses
//! program could not find its terminfo", the suite says no and points at the rule.
//!
//! # The second half: exact matching
//!
//! An allowlist that admits entries it does not name is not an allowlist, and there are two ways
//! this one could: a prefix or substring match (`PATH` admitting `PATHOLOGICAL_SECRET`), and the
//! win32 case fold admitting a name that is not the same name. Both are pinned by the tests below,
//! against `shell_child_env` itself rather than against a re-implementation of it.

use cadre_adapter::pty::SHELL_ENV_ALLOWLIST;

/// One rule the allowlist's prose states, and the names it forbids.
///
/// `matches` takes the name **already upper-cased**, because the win32 half of `shell_child_env`
/// is case-insensitive: a rule that only caught `CADRE_RELAY_SECRET` would miss
/// `Cadre_Relay_Secret`, which is the same variable on that platform.
struct EnvRule {
    /// The sentence in the doc comment this encodes, quoted closely enough to find.
    why: &'static str,
    matches: fn(&str) -> bool,
}

/// A name that is on the allowlist and should not be.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AllowlistViolation {
    pub name: String,
    pub rule: &'static str,
}

const RULES: &[EnvRule] = &[
    EnvRule {
        why: "every CADRE_* — the daemon's own configuration, including the state directory whose \
              daemon.lock carries the loopback token, and CADRE_APPROVAL_TOKEN",
        matches: |name| name.starts_with("CADRE_"),
    },
    EnvRule {
        why:
            "NODE_OPTIONS, NODE_PATH — arbitrary code execution handed to anything the shell starts",
        matches: |name| name.starts_with("NODE_"),
    },
    EnvRule {
        // Not in the prose. Same defect as NODE_OPTIONS for an interpreter the daemon no longer
        // happens to be written in — a shell can still start any of them.
        why: "interpreter search paths, the NODE_PATH hazard for every other language",
        matches: |name| {
            matches!(
                name,
                "PYTHONPATH"
                    | "PYTHONSTARTUP"
                    | "PERL5LIB"
                    | "PERL5OPT"
                    | "RUBYOPT"
                    | "RUBYLIB"
                    | "GEM_PATH"
            )
        },
    },
    EnvRule {
        // Not in the prose either, and one layer *below* the interpreter: no interpreter required.
        why:
            "dynamic loader injection — LD_PRELOAD and friends run attacker code in every process \
              the shell starts, including ones that read no environment of their own",
        matches: |name| name.starts_with("LD_") || name.starts_with("DYLD_"),
    },
    EnvRule {
        why: "*_API_KEY, *_TOKEN, and everything else not named on the list",
        matches: |name| {
            name.ends_with("_API_KEY")
                || name.ends_with("_KEY")
                || name.contains("TOKEN")
                || name.contains("SECRET")
                || name.contains("PASSWORD")
                || name.contains("CREDENTIAL")
        },
    },
    EnvRule {
        why: "SSH_AUTH_SOCK, AWS_* — an agent socket is a live credential, not a setting",
        matches: |name| name.starts_with("SSH_") || name.starts_with("AWS_"),
    },
];

/// Every entry of `names` that contradicts the allowlist's own stated intent.
///
/// Empty is the only acceptable answer for [`cadre_adapter::SHELL_ENV_ALLOWLIST`]; the parameter
/// exists so the rules themselves can be shown to bite (a check that has never rejected anything
/// is indistinguishable from one that cannot).
#[must_use]
pub fn allowlist_violations(names: &[&str]) -> Vec<AllowlistViolation> {
    let mut found = Vec::new();
    for name in names {
        let upper = name.to_uppercase();
        for rule in RULES {
            if (rule.matches)(&upper) {
                found.push(AllowlistViolation {
                    name: (*name).to_string(),
                    rule: rule.why,
                });
                break;
            }
        }
    }
    found
}

/// The shipped allowlist, for a caller that wants to state the same assertion elsewhere.
#[must_use]
pub fn shell_env_allowlist() -> &'static [&'static str] {
    SHELL_ENV_ALLOWLIST
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_adapter::path_search::Platform;
    use cadre_adapter::pty::shell_child_env;
    use std::collections::BTreeMap;

    fn env_of(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    #[test]
    fn the_shipped_allowlist_satisfies_every_rule_its_own_prose_states() {
        let violations = allowlist_violations(SHELL_ENV_ALLOWLIST);
        assert!(
            violations.is_empty(),
            "the allowlist contradicts its stated intent: {violations:#?}"
        );
    }

    #[test]
    fn the_rules_bite_when_given_a_name_that_should_never_be_forwarded() {
        // Without this the test above would pass against a rule set that matches nothing, which is
        // exactly the false-green shape this repository keeps finding.
        let offenders: &[&str] = &[
            "CADRE_APPROVAL_TOKEN",
            "CADRE_RELAY_SECRET",
            "NODE_OPTIONS",
            "PYTHONPATH",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "ANTHROPIC_API_KEY",
            "GITHUB_TOKEN",
            "AWS_SECRET_ACCESS_KEY",
            "SSH_AUTH_SOCK",
        ];
        let violations = allowlist_violations(offenders);
        assert_eq!(
            violations.len(),
            offenders.len(),
            "a name nobody would forward went unflagged: {violations:#?}"
        );
    }

    #[test]
    fn the_rules_are_case_insensitive_because_the_win32_half_of_the_fold_is() {
        // `Cadre_Relay_Secret` and `CADRE_RELAY_SECRET` are one variable on Windows. A rule that
        // only caught the shouted spelling would pass an allowlist that admitted the other.
        assert_eq!(allowlist_violations(&["Cadre_Relay_Secret"]).len(), 1);
        assert_eq!(allowlist_violations(&["ld_preload"]).len(), 1);
    }

    #[test]
    fn a_secret_the_daemon_holds_never_reaches_the_shell_on_either_platform() {
        // The same assertion `cadre_adapter` makes for POSIX, run for Windows too — where the fold
        // is the part that could go wrong, and where this suite actually runs.
        let source = env_of(&[
            ("PATH", "/usr/bin"),
            ("SystemRoot", r"C:\Windows"),
            ("CADRE_RELAY_SECRET", "shhh"),
            ("CADRE_APPROVAL_TOKEN", "a-live-session-token"),
            ("CADRE_HOME", "/state"),
            ("ANTHROPIC_API_KEY", "sk-x"),
            ("AWS_SECRET_ACCESS_KEY", "y"),
            ("SSH_AUTH_SOCK", "/tmp/agent"),
            ("NODE_OPTIONS", "--require /tmp/evil.js"),
            ("LD_PRELOAD", "/tmp/evil.so"),
            ("PYTHONPATH", "/tmp/evil"),
        ]);
        for platform in [Platform::Windows, Platform::Posix] {
            let out = shell_child_env(&source, platform, "xterm-256color");
            let leaked: Vec<&String> = out
                .keys()
                .filter(|k| !allowlist_violations(&[k.as_str()]).is_empty())
                .collect();
            assert!(leaked.is_empty(), "{platform:?} forwarded {leaked:?}");
        }
    }

    #[test]
    fn a_name_that_merely_starts_with_an_allowed_one_is_not_forwarded() {
        // The prefix-match failure. `PATH` is on the list; `PATHOLOGICAL_TOKEN` and `PATH_TO_KEYS`
        // are not, and a `starts_with` implementation would forward both.
        let source = env_of(&[
            ("PATH", "/usr/bin"),
            ("PATHOLOGICAL_TOKEN", "leak"),
            ("PATH_TO_KEYS", "leak"),
            ("XPATH", "leak"),
            ("HOMEBREW_GITHUB_API_TOKEN", "leak"),
        ]);
        for platform in [Platform::Windows, Platform::Posix] {
            let out = shell_child_env(&source, platform, "xterm-256color");
            assert_eq!(out.get("PATH").map(String::as_str), Some("/usr/bin"));
            for name in [
                "PATHOLOGICAL_TOKEN",
                "PATH_TO_KEYS",
                "XPATH",
                "HOMEBREW_GITHUB_API_TOKEN",
            ] {
                assert!(!out.contains_key(name), "{platform:?} forwarded {name}");
            }
        }
    }

    #[test]
    fn the_win32_case_fold_admits_only_names_that_are_genuinely_the_same_name() {
        // Windows compares environment names with an *ordinal uppercase* comparison; the port folds
        // with Rust's Unicode `to_lowercase`. The two agree on ASCII and could in principle
        // disagree elsewhere — U+212A KELVIN SIGN lowercases to `k`, U+017F LATIN SMALL LETTER LONG
        // S uppercases to `S`. Neither can widen this list (no allowlist entry contains a `K`, and
        // the fold is a lowercase one so `ſ` never becomes `s`), and fullwidth forms fold to
        // fullwidth. Pinned rather than argued, because "no entry contains a K" is a property of
        // the list that a future addition could quietly end.
        let source = env_of(&[
            ("PATH", "ascii"),
            ("\u{212A}", "kelvin"),
            ("\u{FF30}\u{FF21}\u{FF34}\u{FF28}", "fullwidth PATH"),
            ("PAT\u{0126}", "not an H"),
            ("ＴＭＰ", "fullwidth TMP"),
        ]);
        let out = shell_child_env(&source, Platform::Windows, "xterm-256color");
        // Exactly PATH and the always-set TERM.
        let mut keys: Vec<&str> = out.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["PATH", "TERM"],
            "the fold admitted a name it does not list"
        );
        assert!(
            !SHELL_ENV_ALLOWLIST
                .iter()
                .any(|n| n.contains('K') || n.contains('k')),
            "an entry now contains a K, which is where the KELVIN SIGN fold would start to matter"
        );
    }

    /// **Issue #148's S8.** Two spellings of one win32 variable forward **one** entry, not two.
    ///
    /// `shellChildEnv` keyed its output by the *source* spelling, so a block carrying both `Path` and
    /// `PATH` folded to one allowlist entry, matched twice, and wrote both — which the sentence two
    /// lines above it in that file said would be wrong. A child then holds two entries for one
    /// variable and which one it reads is undefined. Reachable because `CreateProcess` copies
    /// whatever block it is handed, and `std::env::vars()` reports such a pair as two keys.
    #[test]
    fn two_spellings_of_one_win32_variable_forward_a_single_entry() {
        let source = env_of(&[("PATH", "first"), ("Path", "second"), ("pAtH", "third")]);
        let out = shell_child_env(&source, Platform::Windows, "xterm-256color");
        let mut keys: Vec<&str> = out.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["PATH", "TERM"],
            "one variable must not become several"
        );
        // The first spelling in the (ordered) block wins, which is what `GetEnvironmentVariable`'s
        // case-insensitive search answers with.
        assert_eq!(out.get("PATH").map(String::as_str), Some("first"));
        // ...and on POSIX they are three *different* variables, only one of which is on the list.
        let out = shell_child_env(&source, Platform::Posix, "xterm-256color");
        let mut keys: Vec<&str> = out.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["PATH", "TERM"]);
        assert_eq!(out.get("PATH").map(String::as_str), Some("first"));
    }

    #[test]
    fn a_variable_the_allowlist_names_is_still_forwarded_which_is_what_stops_this_being_a_denylist()
    {
        // The other direction: an allowlist tightened until nothing passes is a shell with no PATH
        // and no SystemRoot, which on Windows is a guaranteed spawn failure (error 87) rather than
        // a neutral default. The suite has to fail if the list is emptied, not only if it grows.
        let out = shell_child_env(
            &env_of(&[
                ("PATH", "/usr/bin"),
                ("SystemRoot", r"C:\Windows"),
                ("HOME", "/home/u"),
            ]),
            Platform::Posix,
            "xterm-256color",
        );
        assert_eq!(out.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(out.get("HOME").map(String::as_str), Some("/home/u"));
    }
}
