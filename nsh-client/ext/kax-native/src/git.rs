//! Local Git inspection utilities for Kax's `nsh/base` `<DiffView>` tabs.

use std::path::Path;
use std::process::Command;

use nsh_core::prelude::*;
use serde::Serialize;

use crate::detect_language_for_path;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitChangedFile {
    pub path: String,
    pub code: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusResponse {
    is_repo: bool,
    branch: String,
    files: Vec<GitChangedFile>,
    error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitDiffResponse {
    path: Option<String>,
    language: String,
    patch: String,
    error: Option<String>,
}

fn run_git(cwd: &str, args: &[&str]) -> Result<std::process::Output, String> {
    Command::new("git")
        .arg("-C")
        .arg(cwd)
        .env("LC_ALL", "C")
        .args(args)
        .output()
        .map_err(|err| format!("failed to run git: {err}"))
}

pub(crate) fn parse_porcelain_z(bytes: &[u8]) -> Vec<GitChangedFile> {
    let mut out = Vec::new();
    let mut parts = bytes.split(|&b| b == 0).peekable();
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let x = entry[0] as char;
        let y = entry[1] as char;
        let path = String::from_utf8_lossy(&entry[3..]).into_owned();
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _orig = parts.next();
        }
        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ';
        let unstaged = !untracked && y != ' ';
        let code = if untracked {
            "?".to_owned()
        } else {
            format!("{x}{y}").trim().to_owned()
        };
        out.push(GitChangedFile {
            path,
            code,
            staged,
            unstaged,
            untracked,
        });
    }
    out
}

pub(crate) fn synthesize_untracked_patch(rel_path: &str, content: &str) -> String {
    let lines: Vec<&str> = content.lines().collect();
    let count = lines.len();
    let mut patch = format!(
        "diff --git a/{rel_path} b/{rel_path}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1,{count} @@\n"
    );
    for line in lines {
        patch.push('+');
        patch.push_str(line);
        patch.push('\n');
    }
    patch
}

/// Local Git inspection utilities for `<DiffView>` reference tabs.
#[module]
pub struct LocalGit;

#[module]
impl LocalGit {
    /// Returns porcelain `-z` working-tree status as JSON for `cwd`.
    pub fn status(cwd: String) -> String {
        let resp = match run_git(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"]) {
            Ok(head_out) if head_out.status.success() => {
                let branch = String::from_utf8_lossy(&head_out.stdout)
                    .trim()
                    .to_owned();
                match run_git(&cwd, &["status", "--porcelain=v1", "-z", "-uall"]) {
                    Ok(st_out) if st_out.status.success() => GitStatusResponse {
                        is_repo: true,
                        branch,
                        files: parse_porcelain_z(&st_out.stdout),
                        error: None,
                    },
                    Ok(st_out) => GitStatusResponse {
                        is_repo: true,
                        branch,
                        files: Vec::new(),
                        error: Some(String::from_utf8_lossy(&st_out.stderr).trim().to_owned()),
                    },
                    Err(err) => GitStatusResponse {
                        is_repo: false,
                        branch: String::new(),
                        files: Vec::new(),
                        error: Some(err),
                    },
                }
            }
            Ok(_) => GitStatusResponse {
                is_repo: false,
                branch: String::new(),
                files: Vec::new(),
                error: None,
            },
            Err(err) => GitStatusResponse {
                is_repo: false,
                branch: String::new(),
                files: Vec::new(),
                error: Some(err),
            },
        };
        serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_owned())
    }

    /// Returns a unified diff patch for `cwd` (whole repo when `path` is null, or a single file).
    pub fn diff(cwd: String, path: Option<String>) -> String {
        let lang = path
            .as_deref()
            .map(detect_language_for_path)
            .unwrap_or("plaintext")
            .to_owned();

        let mut args: Vec<&str> = vec!["diff", "--no-color", "HEAD"];
        if let Some(ref p) = path {
            args.push("--");
            args.push(p.as_str());
        }

        let resp = match run_git(&cwd, &args) {
            Ok(out) if out.status.success() => {
                let mut patch = String::from_utf8_lossy(&out.stdout).into_owned();
                if let Some(ref rel) = path {
                    if patch.trim().is_empty() {
                        let full = Path::new(&cwd).join(rel);
                        if let Ok(bytes) = std::fs::read(&full) {
                            let is_binary = bytes.iter().take(8192).any(|&b| b == 0);
                            if !is_binary && bytes.len() <= 512 * 1024 {
                                let text = String::from_utf8_lossy(&bytes);
                                patch = synthesize_untracked_patch(rel, &text);
                            }
                        }
                    }
                } else if let Ok(st_out) = run_git(&cwd, &["status", "--porcelain=v1", "-z", "-uall"]) {
                    if st_out.status.success() {
                        for entry in parse_porcelain_z(&st_out.stdout) {
                            if !entry.untracked {
                                continue;
                            }
                            let full = Path::new(&cwd).join(&entry.path);
                            if let Ok(bytes) = std::fs::read(&full) {
                                let is_binary = bytes.iter().take(8192).any(|&b| b == 0);
                                if !is_binary && bytes.len() <= 512 * 1024 {
                                    let text = String::from_utf8_lossy(&bytes);
                                    if !patch.is_empty() && !patch.ends_with('\n') {
                                        patch.push('\n');
                                    }
                                    patch.push_str(&synthesize_untracked_patch(&entry.path, &text));
                                }
                            }
                        }
                    }
                }
                GitDiffResponse {
                    path,
                    language: lang,
                    patch,
                    error: None,
                }
            }
            Ok(out) => {
                let mut fallback = vec!["diff", "--no-color"];
                if let Some(ref p) = path {
                    fallback.push("--");
                    fallback.push(p.as_str());
                }
                match run_git(&cwd, &fallback) {
                    Ok(fb) if fb.status.success() => GitDiffResponse {
                        path,
                        language: lang,
                        patch: String::from_utf8_lossy(&fb.stdout).into_owned(),
                        error: None,
                    },
                    _ => GitDiffResponse {
                        path,
                        language: lang,
                        patch: String::new(),
                        error: Some(String::from_utf8_lossy(&out.stderr).trim().to_owned()),
                    },
                }
            }
            Err(err) => GitDiffResponse {
                path,
                language: lang,
                patch: String::new(),
                error: Some(err),
            },
        };
        serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_owned())
    }
}
