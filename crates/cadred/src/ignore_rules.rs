//! Project `.gitignore` rules evaluated in-process for `rewind_files` checkpoints.
//! Neither Git nor the user's index participates.

use crate::asset_studio::StudioError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const FILE: &str = ".gitignore";
pub const MAX_BYTES: u64 = 16 * 1024;
const CONFIG_FILE: &str = "gear-zero.build.json";

type Result<T> = std::result::Result<T, StudioError>;

fn fail(code: &str, message: &str) -> StudioError {
    StudioError::new(code, message)
}

pub fn is_rule_file(path: &str) -> bool {
    path.rsplit('/').next() == Some(FILE)
}

fn secret(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    name == ".env"
        || (name.starts_with(".env.") && !matches!(name.as_str(), ".env.example" | ".env.sample"))
        || matches!(
            name.as_str(),
            ".npmrc" | ".pypirc" | ".netrc" | "id_rsa" | "id_ed25519" | ".gitmodules"
        )
        || [".pem", ".p12", ".pfx", ".key"]
            .iter()
            .any(|s| name.ends_with(s))
}

fn safe(path: &str) -> Result<()> {
    if path.is_empty()
        || path.len() > 512
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|p| {
            matches!(
                p.to_lowercase().as_str(),
                "" | "."
                    | ".."
                    | ".git"
                    | ".godot"
                    | ".cadre"
                    | ".gear-zero"
                    | "node_modules"
                    | ".ssh"
                    | ".aws"
                    | ".gnupg"
            )
        })
    {
        return Err(fail(
            "INVALID_PATH",
            &format!("unsupported ignore rule path: {path}"),
        ));
    }
    if secret(path) {
        return Err(fail(
            "SENSITIVE_FILE",
            "credential files and submodules cannot be used as ignore rules",
        ));
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rules {
    pub files: BTreeMap<String, String>,
}

impl Rules {
    pub fn validate(&self) -> Result<()> {
        if self.files.len() > 256
            || self.files.values().map(String::len).sum::<usize>() > 256 * 1024
        {
            return Err(fail(
                "IGNORE_LIMIT",
                "at most 256 .gitignore files totaling 256 KiB are allowed",
            ));
        }
        let mut spellings = BTreeMap::new();
        for (path, content) in &self.files {
            safe(path)?;
            let mut prefix = String::new();
            for part in path.split('/') {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(part);
                if spellings
                    .insert(prefix.to_lowercase(), prefix.clone())
                    .is_some_and(|old| old != prefix)
                {
                    return Err(fail(
                        "CASE_COLLISION",
                        ".gitignore paths differ only by case",
                    ));
                }
            }
            if !is_rule_file(path) || content.len() as u64 > MAX_BYTES || content.contains('\0') {
                return Err(fail(
                    "IGNORE_INVALID",
                    &format!("{path} must be a UTF-8 .gitignore file <= 16 KiB without NUL bytes"),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
struct Pattern {
    base: String,
    text: String,
    negated: bool,
    directory: bool,
    slash: bool,
}

pub struct Matcher {
    patterns: Vec<Pattern>,
    controls: BTreeSet<String>,
}

impl Matcher {
    pub fn new(rules: &Rules) -> Result<Self> {
        rules.validate()?;
        let mut patterns = Vec::new();
        for (path, content) in &rules.files {
            let base = path
                .rsplit_once('/')
                .map(|(p, _)| p)
                .unwrap_or("")
                .to_owned();
            for raw in content.lines() {
                let mut line = raw.to_owned();
                while matches!(line.as_bytes().last(), Some(b' ' | b'\t')) {
                    let mut slashes = 0;
                    for byte in line.as_bytes().iter().rev().skip(1) {
                        if *byte == b'\\' {
                            slashes += 1;
                        } else {
                            break;
                        }
                    }
                    if slashes % 2 == 1 {
                        break;
                    }
                    line.pop();
                }
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let negated = line.starts_with('!') && !line.starts_with("\\!");
                if negated {
                    line.remove(0);
                }
                if line.starts_with('\\')
                    && line
                        .as_bytes()
                        .get(1)
                        .is_some_and(|b| *b == b'#' || *b == b'!')
                {
                    line.remove(0);
                }
                let directory = line.ends_with('/');
                if directory {
                    line.pop();
                }
                let anchored = line.starts_with('/');
                if anchored {
                    line.remove(0);
                }
                let text = line.replace("\\ ", " ");
                if !text.is_empty() {
                    patterns.push(Pattern {
                        base: base.clone(),
                        slash: anchored || text.contains('/'),
                        text,
                        negated,
                        directory,
                    });
                }
            }
        }
        Ok(Self {
            patterns,
            controls: rules.files.keys().cloned().collect(),
        })
    }

    pub fn excludes(&mut self, path: &str, directory: bool) -> Result<bool> {
        if !directory && (self.controls.contains(path) || path == CONFIG_FILE) {
            return Ok(false);
        }
        if safe(path).is_err() {
            return Ok(false);
        }
        let mut ignored = false;
        for rule in &self.patterns {
            let relative = if rule.base.is_empty() {
                path
            } else if path == rule.base {
                ""
            } else if let Some(rest) = path.strip_prefix(&format!("{}/", rule.base)) {
                rest
            } else {
                continue;
            };
            let matched = if rule.directory {
                let dir_target = if directory {
                    Some(relative)
                } else {
                    relative.rsplit_once('/').map(|(parent, _)| parent)
                };
                dir_target.is_some_and(|target| {
                    let mut prefix = String::new();
                    target.split('/').enumerate().any(|(index, part)| {
                        if index > 0 {
                            prefix.push('/');
                        }
                        prefix.push_str(part);
                        if rule.slash {
                            glob_match(&rule.text, &prefix)
                        } else {
                            glob_match(&rule.text, part) || glob_match(&rule.text, &prefix)
                        }
                    })
                })
            } else if rule.slash {
                glob_match(&rule.text, relative)
            } else {
                relative.split('/').any(|part| glob_match(&rule.text, part))
            };
            if matched {
                ignored = !rule.negated;
            }
        }
        Ok(ignored)
    }
}

/// O(P * V) iterative DP glob matcher — no recursion (no stack overflow) and no exponential
/// backtracking on repeated `*` / `**` wildcards.
fn glob_match(pattern: &str, value: &str) -> bool {
    let p = pattern.as_bytes();
    let v = value.as_bytes();
    let vlen = v.len();
    let mut dp = vec![false; vlen + 1];
    let mut next = vec![false; vlen + 1];
    dp[0] = true;

    let mut pi = 0;
    while pi < p.len() {
        next.fill(false);
        if p[pi] == b'*' {
            let double = pi + 1 < p.len() && p[pi + 1] == b'*';
            if double {
                // `**` matches zero or more bytes including `/`.
                let mut seen = false;
                for vi in 0..=vlen {
                    if dp[vi] {
                        seen = true;
                    }
                    next[vi] = seen;
                }
                pi += 2;
            } else {
                // Single `*` matches zero or more non-`/` bytes.
                let mut seen = false;
                for vi in 0..=vlen {
                    if dp[vi] {
                        seen = true;
                    }
                    next[vi] = seen;
                    if vi < vlen && v[vi] == b'/' {
                        seen = false;
                    }
                }
                pi += 1;
            }
        } else if p[pi] == b'?' {
            for vi in 0..vlen {
                if dp[vi] && v[vi] != b'/' {
                    next[vi + 1] = true;
                }
            }
            pi += 1;
        } else {
            let ch = p[pi];
            for vi in 0..vlen {
                if dp[vi] && v[vi] == ch {
                    next[vi + 1] = true;
                }
            }
            pi += 1;
        }
        std::mem::swap(&mut dp, &mut next);
    }
    dp[vlen]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_globs_negations_and_directories() {
        let mut rules = Rules::default();
        rules
            .files
            .insert(".gitignore".into(), "*.tmp\n!keep.tmp\nbuild/\n".into());
        let mut matcher = Matcher::new(&rules).unwrap();
        assert!(matcher.excludes("a.tmp", false).unwrap());
        assert!(!matcher.excludes("keep.tmp", false).unwrap());
        assert!(matcher.excludes("build", true).unwrap());
        assert!(!matcher.excludes("build", false).unwrap());
        assert!(matcher.excludes("build/out.bin", false).unwrap());
        assert!(matcher.excludes("sub/build/out.bin", false).unwrap());
        assert!(!matcher.excludes(".gitignore", false).unwrap());
    }

    #[test]
    fn repeated_wildcards_do_not_backtrack_or_overflow_stack() {
        let mut rules = Rules::default();
        let pattern = format!("{}z", "**a".repeat(200));
        rules.files.insert(".gitignore".into(), pattern);
        let mut matcher = Matcher::new(&rules).unwrap();
        let target = "a".repeat(400);
        assert!(!matcher.excludes(&target, false).unwrap());
    }
}
