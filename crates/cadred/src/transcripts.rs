//! Where a vendor keeps a transcript — `host.ts`'s `locateTranscriptById` and
//! `vendorTranscriptPath`.
//!
//! Two questions that look like one and are not, which is why `cadre-daemon` declares two traits
//! for them:
//!
//! - **Where is it now?** ([`cadre_daemon::LocateTranscript`]) — a search of the vendor roots for a
//!   file whose first line claims this session id. Used by archiving and by durability layer 2.
//! - **Where *would* it be?** ([`cadre_daemon::VendorTranscriptPath`]) — computed rather than found,
//!   because durability layer 3 restores a transcript the vendor has already swept, so by
//!   definition there is no file to search for.
//!
//! # Layer 3 is Claude-only, and that is honest rather than incomplete
//!
//! Claude's layout is derivable: `~/.claude/projects/<mangled cwd>/<sessionId>.jsonl`. Codex's is
//! not — its rollout filename embeds the creation timestamp, so a swept Codex rollout cannot be put
//! back under a name `codex resume` will look for. [`VendorTranscripts::path_for`] returns `None`
//! for Codex, which makes layer 3 a no-op there rather than a guess at a path the vendor will not
//! read.
//!
//! # The search is bounded by the filename before it is bounded by the file
//!
//! `locateTranscriptById` walks the vendor root for `*.jsonl` and, *before* opening anything,
//! rejects every path whose name cannot belong to this session: Claude's stem is the id, Codex's
//! name ends in `-<id>`. Only a surviving candidate is read (a 64 KiB first-line read). On this
//! machine's corpus that is the difference between one file read and ~1,100.

use std::path::{Path, PathBuf};

use cadre_protocol::generated::Vendor;

/// Both halves, on one type: they answer about the same directory layout, and splitting them would
/// be two places to update when a vendor moves its files.
#[derive(Debug, Clone, Copy)]
pub struct VendorTranscripts;

/// Which on-disk transcript convention a vendor writes.
///
/// Narrower than `Vendor` on purpose: it names only the vendors that write a transcript CADRE can
/// find, so the "which vendor?" question is answered **once**, at the point where "none of them"
/// is still a legal answer. Matching on `Vendor` three times in one function would have made the
/// two later matches invent an arm for a vendor the first one had already ruled out.
#[derive(Debug, Clone, Copy)]
enum Layout {
    Claude,
    Codex,
}

/// Claude maps a cwd to a project directory by replacing `[:\\/.]` with `-`.
///
/// Example: `C:\Users\you` -> `C--Users-you` (the colon and the backslash each become a dash).
#[must_use]
pub fn claude_project_hash_for(cwd: &str) -> String {
    cwd.chars()
        .map(|c| {
            if matches!(c, ':' | '\\' | '/' | '.') {
                '-'
            } else {
                c
            }
        })
        .collect()
}

#[async_trait::async_trait]
impl cadre_daemon::LocateTranscript for VendorTranscripts {
    async fn locate(
        &self,
        vendor: Vendor,
        session_id: &str,
        vendor_session_id: Option<&str>,
    ) -> Option<PathBuf> {
        let target = vendor_session_id.unwrap_or(session_id);
        // **The vendor decides whether there is anything to search at all**, which is why the
        // root and the layout are read together rather than in three separate `match`es. An ACP
        // vendor has neither: it is not "a layout CADRE has not learned yet", it is a vendor that
        // need not write a transcript file, so there is no directory to walk and no filename
        // convention to test. See D12 — this is the same fact that makes take-over unsupported.
        let (root, layout) = match vendor {
            Vendor::Claude => (crate::mirror::claude_projects_root(), Layout::Claude),
            Vendor::Codex => (crate::mirror::codex_sessions_root(), Layout::Codex),
            Vendor::Gemini => return None,
        };
        for path in jsonl_files(&root) {
            let name = path.file_name()?.to_string_lossy().into_owned();
            match layout {
                Layout::Claude if name != format!("{target}.jsonl") => continue,
                Layout::Codex if !name.ends_with(&format!("-{target}.jsonl")) => continue,
                _ => {}
            }
            let found = match layout {
                Layout::Claude => cadre_adapter::claude_tail::locate_claude(&path).await,
                Layout::Codex => cadre_adapter::codex_tail::locate_codex(&path).await,
            };
            // The filename got us here; the *content* is what confirms it. A file named after this
            // session that does not claim to be it is not it.
            if found.is_some_and(|location| location.session_id == target) {
                return Some(path);
            }
        }
        None
    }
}

impl cadre_daemon::VendorTranscriptPath for VendorTranscripts {
    fn path_for(&self, vendor: Vendor, native_session_id: &str, cwd: &str) -> Option<PathBuf> {
        match vendor {
            Vendor::Claude => Some(
                crate::mirror::claude_projects_root()
                    .join(claude_project_hash_for(cwd))
                    .join(format!("{native_session_id}.jsonl")),
            ),
            // See the module docs: a Codex rollout's name embeds its creation timestamp, which a
            // restore cannot reconstruct.
            Vendor::Codex => None,
            // A different `None` from Codex's, and worth distinguishing. Codex's is "the path
            // exists but cannot be recomputed"; this is "there is no such path" — an ACP agent is
            // resumed by a protocol method against a live process, not by a file a CLI rereads,
            // so layer 3 has nothing to restore *into* rather than nowhere to put it.
            Vendor::Gemini => None,
        }
    }
}

fn jsonl_files(root: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "jsonl") {
                out.push(path);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_daemon::VendorTranscriptPath as _;

    #[test]
    fn a_windows_cwd_becomes_claudes_project_directory_name() {
        // The exact mangling, because a near-miss produces a plausible path that holds no file and
        // makes layer 3 silently restore nothing.
        assert_eq!(claude_project_hash_for("C:\\Users\\you"), "C--Users-you");
        assert_eq!(
            claude_project_hash_for("/home/ada/proj.v2"),
            "-home-ada-proj-v2"
        );
    }

    #[test]
    fn codex_has_no_computable_transcript_path() {
        assert_eq!(
            VendorTranscripts.path_for(Vendor::Codex, "abc", "/tmp"),
            None
        );
        let claude = VendorTranscripts
            .path_for(Vendor::Claude, "abc", "/tmp")
            .expect("claude path");
        assert!(
            claude.ends_with("-tmp/abc.jsonl") || claude.ends_with("-tmp\\abc.jsonl"),
            "{claude:?}"
        );
    }
}
