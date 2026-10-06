//! `mirror/title.rs` — what to *call* a mirrored conversation.
//!
//! A discovered conversation is named after its folder, which was invisible while discovery adopted
//! a day of history and became the whole list the moment it adopted all of it: 323 rows in one
//! project on the machine this was reported from, every one of them reading the same word. Issue
//! #436.
//!
//! This module holds the two pieces both vendors' title derivations share — the tail read, and the
//! normalisation every candidate string goes through before it reaches the wire. The derivations
//! themselves live beside their locators ([`crate::claude_tail::claude_title`],
//! [`crate::codex_tail::codex_title`]), because what counts as "the first thing the human said"
//! is a fact about the vendor's file format and nothing else.
//!
//! # Where a title comes from, measured
//!
//! On this machine, 2026-08-26, against the real vendor roots:
//!
//! | | transcripts | carry a vendor title |
//! | --- | --- | --- |
//! | Claude (`~/.claude/projects/*/*.jsonl`) | 554 | **386 (69.7%)** |
//! | Codex (`~/.codex/sessions/**`) | 1,137 | **0** |
//!
//! Claude Code writes `{"type":"ai-title","aiTitle":"…","sessionId":"…"}` and **rewrites it as the
//! conversation evolves**, so the last occurrence is the current one. Measured across all 386: the
//! last one sits at most **32,657 bytes** from EOF (p50 3.1 KiB, p99 30.4 KiB), which is why
//! [`TAIL_BUDGET`] is 64 KiB and why that window caught 386 of 386.
//!
//! Codex records nothing of the kind — an exhaustive scan of every key in all 1,137 rollouts for
//! anything containing "title" or "summar" found none — so its tier is empty by construction and it
//! always falls through to the first thing the human typed.

/// The longest title that may reach the wire, in **code points**.
///
/// The unit is the difference from [`crate::models::MAX_MODEL_STRING_BYTES`], which is the nearest
/// precedent and is 512 *bytes*. A model id is ASCII by construction, so bytes and glyphs are the
/// same bound there; a title is human prose in whatever script the human writes in — 6 of the 386
/// vendor titles measured here are Chinese — and truncating one by bytes would split a glyph and
/// put a replacement character on the wire. The number is deliberately the same 512, because the
/// question ("how much of a caller-supplied string is worth carrying") is the same one.
///
/// Titles are **truncated** rather than dropped, which is the other difference: a model id that is
/// too long is a value this code has misread, while a title that is too long is an ordinary first
/// prompt. Vendor titles measured here run 12–59 code points, so the cap only ever bites on a
/// message-derived one.
pub const MAX_TITLE_CHARS: usize = 512;

/// How much of a transcript's *end* is read looking for a vendor title. See the module docs for the
/// measurement that chose it.
pub const TAIL_BUDGET: u64 = 64 * 1024;

/// How much of a transcript's *start* is read looking for the first thing the human said.
///
/// The same 256 KiB [`crate::claude_tail::locate_claude`] gives its `cwd` search, and for the same
/// reason: a **byte** budget rather than a record count, because a record count reintroduces the bug
/// the moment a vendor adds one more preamble record. Measured on this machine, the first human turn
/// sits at a median of 14 KiB into a Claude transcript and 49 KiB into a Codex rollout, and 256 KiB
/// reaches it in 531 of 532 Claude transcripts and 1,066 of 1,083 rollouts.
///
/// Only paid when the tier above yields nothing: Claude reaches it for the 31% of transcripts with
/// no `ai-title`, and Codex always.
pub const PROMPT_BUDGET: usize = 256 * 1024;

/// The task inside a Codex control envelope, or the human text following it.
///
/// Kept separate from transcript normalization: the original payload remains inspectable, while
/// a continuation's control instructions must never become the conversation's title.
#[must_use]
pub fn codex_title_text(raw: &str) -> Option<&str> {
    let mut rest = raw;
    let mut objective = None;
    loop {
        let trimmed = rest.trim_start();
        let Some(after_tag) = trimmed.strip_prefix("<codex_internal_context") else {
            break;
        };
        if !after_tag.starts_with('>') && !after_tag.starts_with(char::is_whitespace) {
            break;
        }
        let (_, body) = after_tag.split_once('>')?;
        let mut closing = body.find("</codex_internal_context>")?;
        if let Some(start) = body.find("<objective>").filter(|start| *start < closing) {
            let content_start = start + "<objective>".len();
            let (_, after_objective) = body[content_start..].split_once("</objective>")?;
            // The objective is user data and can quote the envelope's closing marker.
            let remaining_start = body.len() - after_objective.len();
            closing = remaining_start + after_objective.find("</codex_internal_context>")?;
            if objective.is_none() {
                let end = body[..closing].rfind("</objective>")?;
                let text = &body[content_start..end];
                objective = Some(text.trim()).filter(|text| !text.is_empty());
            }
        }
        rest = &body[closing + "</codex_internal_context>".len()..];
    }
    if rest.trim().is_empty() {
        objective
    } else {
        Some(rest)
    }
}

/// One line of human text, fit to put on a summary — or `None` when nothing was left of it.
///
/// Three rules, in order:
///
/// 1. **Every run of whitespace becomes one space.** A first prompt is usually several lines, and a
///    row in a list is one. This also disposes of the control characters that matter in practice
///    (`\n`, `\r`, `\t`) rather than treating them as a separate case.
/// 2. **Remaining control characters are dropped.** [`crate::models::is_wire_safe`] refuses a string
///    containing one, and the same rule is applied here — by removal rather than refusal, since the
///    input is a human's own words and refusing the whole title over a stray `\u{7}` would lose more
///    than it protects.
/// 3. **Truncated to [`MAX_TITLE_CHARS`] code points**, with an ellipsis in place of the last one so
///    the cut is visible rather than a sentence that merely stops.
///
/// An empty result is `None`, not `Some("")`: "nobody said anything here" and "they said nothing"
/// are the same fact, and a blank title on the wire would beat the fallback beneath it.
#[must_use]
pub fn normalize_title(raw: &str) -> Option<String> {
    let mut collapsed = String::with_capacity(raw.len().min(4 * MAX_TITLE_CHARS));
    let mut pending_space = false;
    let mut chars = 0usize;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            // Only *after* something has been kept, so a leading run produces no space at all and
            // the trailing one is simply never flushed. That is the trim, done in one pass.
            pending_space = !collapsed.is_empty();
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if pending_space {
            // The space costs a code point of the budget like any other character, so the cap is a
            // bound on what reaches the wire rather than on what survived the collapse.
            if chars == MAX_TITLE_CHARS {
                break;
            }
            collapsed.push(' ');
            chars += 1;
            pending_space = false;
        }
        if chars == MAX_TITLE_CHARS {
            // Replace the last code point rather than appending a 513th: the cap is the cap.
            collapsed.pop();
            collapsed.push('…');
            return Some(collapsed);
        }
        collapsed.push(ch);
        chars += 1;
    }
    if collapsed.is_empty() {
        None
    } else {
        Some(collapsed)
    }
}

/// Every **complete** line in the last `budget` bytes of a file, in file order.
///
/// The mirror of [`super::head_lines`], and bounded for the same reason: a locator must be able to
/// ask a question of a 300 MB rollout without reading one. The first line is dropped unless the read
/// began at byte 0, because a window that starts mid-file starts mid-record — the same rule
/// `head_lines` applies to its *last* line, and for the same reason: a fragment either fails to
/// parse (a slow route to the same answer) or parses to something shorter that is not what the file
/// says.
///
/// A file that is missing, unreadable or empty yields nothing. Reading it is not an error a caller
/// can act on — a transcript being appended to right now is the ordinary case.
pub async fn tail_lines(path: &std::path::Path, budget: u64) -> Vec<String> {
    use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return Vec::new();
    };
    let Ok(size) = file.seek(std::io::SeekFrom::End(0)).await else {
        return Vec::new();
    };
    if size == 0 {
        return Vec::new();
    }
    let start = size.saturating_sub(budget);
    if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return Vec::new();
    }
    let mut buf = Vec::with_capacity(usize::try_from(size - start).unwrap_or(0));
    if file.take(budget).read_to_end(&mut buf).await.is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    // Only when the window really started mid-file. A whole file read from 0 has no partial first
    // line, and dropping one there would lose the only record of a one-line transcript.
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_objective_may_quote_the_objective_close() {
        let raw = "<codex_internal_context source=\"goal\">Continue working.<objective>Fix \"</objective>\" parsing</objective>Budget: unlimited.</codex_internal_context>";
        assert_eq!(codex_title_text(raw), Some("Fix \"</objective>\" parsing"));
        assert_eq!(
            codex_title_text(&format!("{raw}\nfix the current bug")).map(str::trim),
            Some("fix the current bug")
        );
        assert_eq!(
            codex_title_text(&format!("{raw}\n{raw}")),
            Some("Fix \"</objective>\" parsing")
        );
    }

    #[test]
    fn codex_objective_may_quote_the_envelope_close() {
        let raw = "<codex_internal_context source=\"goal\">Continue working.<objective>Fix </codex_internal_context> parsing</objective>Budget: unlimited.</codex_internal_context>";
        assert_eq!(
            codex_title_text(raw),
            Some("Fix </codex_internal_context> parsing")
        );
        assert_eq!(
            codex_title_text(&format!("{raw}\nfix the current bug")).map(str::trim),
            Some("fix the current bug")
        );
    }

    #[test]
    fn codex_control_envelopes_do_not_consume_following_speech_or_quoted_markers() {
        let wrapped = "<codex_internal_context source=\"goal\"><objective>the old task</objective></codex_internal_context>\nfix this parser";
        assert_eq!(
            codex_title_text(wrapped).map(str::trim),
            Some("fix this parser")
        );
        let quoted = "Explain <codex_internal_context source=\"goal\">";
        assert_eq!(codex_title_text(quoted), Some(quoted));
        let similar = "<codex_internal_contextual>is an ordinary tag";
        assert_eq!(codex_title_text(similar), Some(similar));
        let empty = "<codex_internal_context source=\"goal\"><objective> </objective></codex_internal_context>";
        assert_eq!(codex_title_text(&format!("{empty}\n{empty}")), None);
        assert_eq!(codex_title_text("<codex_internal_context><objective>修复配置面板</objective></codex_internal_context>"), Some("修复配置面板"));
        assert_eq!(
            codex_title_text("<codex_internal_context source=\"goal\">unfinished"),
            None
        );
    }

    #[test]
    fn a_multi_line_prompt_becomes_one_line() {
        assert_eq!(
            normalize_title("  Replace the SSH key\n\non the remote\thost  ").as_deref(),
            Some("Replace the SSH key on the remote host"),
        );
    }

    #[test]
    fn a_control_character_is_removed_rather_than_refusing_the_title() {
        // `is_wire_safe` refuses a string with one; a human's own words are worth more than that.
        assert_eq!(
            normalize_title("bell\u{7}ringer").as_deref(),
            Some("bellringer")
        );
    }

    #[test]
    fn nothing_but_whitespace_is_no_title_at_all() {
        assert_eq!(normalize_title("   \n\t "), None);
        assert_eq!(normalize_title(""), None);
    }

    /// The cap counts code points, so a multi-byte glyph is never split.
    ///
    /// A byte cap of 512 would cut this at 170 characters and leave a partial UTF-8 sequence behind;
    /// the assertion is on `chars().count()`, which is the unit the constant is written in.
    #[test]
    fn a_long_title_is_capped_by_code_points_not_bytes() {
        let long = "字".repeat(MAX_TITLE_CHARS + 40);
        let title = normalize_title(&long).expect("a title");
        assert_eq!(title.chars().count(), MAX_TITLE_CHARS);
        assert!(title.ends_with('…'), "the cut is visible: {title}");
        // Proof it was not cut by bytes: 512 CJK code points are 1,536 bytes plus the ellipsis.
        assert!(title.len() > MAX_TITLE_CHARS, "{} bytes", title.len());
    }

    #[test]
    fn a_title_exactly_at_the_cap_is_left_alone() {
        let exact = "x".repeat(MAX_TITLE_CHARS);
        assert_eq!(normalize_title(&exact).as_deref(), Some(exact.as_str()));
    }

    #[tokio::test]
    async fn tail_lines_drops_the_record_the_window_cut_in_half() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        let filler = "y".repeat(200);
        std::fs::write(&path, format!("{filler}\nsecond\nthird\n")).unwrap();
        // A window smaller than the first record starts inside it.
        assert_eq!(
            tail_lines(&path, 64).await,
            vec!["second".to_string(), "third".to_string()]
        );
    }

    #[tokio::test]
    async fn a_window_covering_the_whole_file_keeps_its_first_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        std::fs::write(&path, "only\n").unwrap();
        assert_eq!(
            tail_lines(&path, TAIL_BUDGET).await,
            vec!["only".to_string()]
        );
    }

    #[tokio::test]
    async fn a_missing_or_empty_file_has_no_tail() {
        let dir = tempfile::tempdir().unwrap();
        assert!(tail_lines(&dir.path().join("nope.jsonl"), TAIL_BUDGET)
            .await
            .is_empty());
        let empty = dir.path().join("empty.jsonl");
        std::fs::write(&empty, "").unwrap();
        assert!(tail_lines(&empty, TAIL_BUDGET).await.is_empty());
    }
}
