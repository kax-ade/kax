//! The fields of a `<task-notification>`, parsed once.
//!
//! Claude Code queues one of these as a user turn when a background task ends — a `Bash` call run
//! with `run_in_background`, or an `Agent` launched asynchronously. It is the *end* of both
//! lifecycles, and the one record that names the call it belongs to (`<tool-use-id>`), so the board
//! can close the right row. Measured over every transcript on the machine this was written on:
//!
//! ```text
//! <task-notification>
//! <task-id>bn0zrmlgx</task-id>
//! <tool-use-id>toolu_013GK3AVZYe3MMn1ez4KhC8M</tool-use-id>
//! <output-file>…\tasks\bn0zrmlgx.output</output-file>
//! <status>completed</status>                     3,574 completed · 163 failed · 123 killed
//! <summary>Background command "…" completed (exit code 0)</summary>
//! </task-notification>
//! ```
//!
//! Parsed here, in the adapter, rather than by the client: the same structured `task` then reaches
//! the desktop, the browser archive reader and any future consumer from one place, and a change in
//! Claude's tag names is one edit. `<output-file>` is deliberately **not** carried — the daemon
//! derives the path from the transcript it already knows (`cadred::task_output`), and a path
//! received from a transcript is a path the agent wrote.

use serde_json::{json, Value};

/// `{taskId, toolUseId, status, summary}`, each present when its tag is; `None` when no tag is.
///
/// A tag's body is taken verbatim, trimmed. Only the notification's **own** tags are read: Claude
/// writes them before the `<result>` that quotes the child's or the command's output, and that
/// output is arbitrary text — a `<status>` inside it is not the task's status. So the search
/// stops at the first `<result>`, and a tag the notification lacks stays absent rather than being
/// borrowed from the payload. (Raised by an independent review.)
#[must_use]
pub fn task_notification_fields(detail: &str) -> Option<Value> {
    let own = result_start(detail).map_or(detail, |at| &detail[..at]);
    let mut out = serde_json::Map::new();
    for (tag, key) in [
        ("task-id", "taskId"),
        ("tool-use-id", "toolUseId"),
        ("status", "status"),
        ("summary", "summary"),
    ] {
        if let Some(body) = tag_body(own, tag) {
            out.insert(key.to_owned(), json!(body));
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

/// Where the notification's own `<result>` element starts: the first `<result>` that opens a line,
/// which is how Claude writes it. A `<result>` inside a summary's text sits mid-line and is not it.
fn result_start(text: &str) -> Option<usize> {
    text.match_indices("<result>")
        .map(|(at, _)| at)
        .find(|&at| at == 0 || text.as_bytes()[at - 1] == b'\n')
}

/// The trimmed text between the first `<tag>` and the `</tag>` that follows it, if both exist and
/// the body is non-empty.
fn tag_body<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    let body = text[start..end].trim();
    (!body.is_empty()).then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tag_is_read_by_its_exact_name() {
        let fields = task_notification_fields(
            "<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>\
             <status>failed</status><summary>Background command \"x\" failed with exit code 1</summary></task-notification>",
        )
        .expect("fields");
        assert_eq!(fields["taskId"], json!("a"));
        assert_eq!(fields["toolUseId"], json!("t"));
        assert_eq!(fields["status"], json!("failed"));
        assert_eq!(
            fields["summary"],
            json!("Background command \"x\" failed with exit code 1")
        );
    }

    #[test]
    fn a_payload_without_tags_names_nothing() {
        assert_eq!(
            task_notification_fields("<task-notification>done</task-notification>"),
            None
        );
        assert_eq!(task_notification_fields(""), None);
    }

    /// A `<status>` inside the quoted `<result>` is the child's text, not the task's status — whether
    /// or not the notification has a status of its own. Drop the cut at `<result>` and the second
    /// case reads the child's words as the lifecycle.
    #[test]
    fn tags_inside_the_result_are_never_the_notifications_own() {
        let fields = task_notification_fields(
            "<status>completed</status><result>the child said <status>failed</status></result>",
        )
        .expect("fields");
        assert_eq!(fields["status"], json!("completed"));

        let borrowed = task_notification_fields(
            "<task-id>a</task-id>\n<result>see <status>failed</status> and <summary>x</summary></result>",
        )
        .expect("fields");
        assert_eq!(borrowed, json!({ "taskId": "a" }));

        // The literal `<result>` inside a summary's text is not the result element; the tags after
        // it are still the notification's own. (Second-pass review.)
        let literal = task_notification_fields(
            "<task-id>a</task-id>\n<summary>Agent \"print <result> tags\" finished</summary>\n<status>completed</status>\n<result>body</result>",
        )
        .expect("fields");
        assert_eq!(
            literal["summary"],
            json!("Agent \"print <result> tags\" finished")
        );
        assert_eq!(literal["status"], json!("completed"));
    }

    #[test]
    fn an_unclosed_or_empty_tag_is_skipped() {
        assert_eq!(task_notification_fields("<task-id>abc"), None);
        assert_eq!(task_notification_fields("<task-id>  </task-id>"), None);
    }
}
