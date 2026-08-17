//! Errors.
//!
//! The organising rule, taken from the daemon's own contract: **an operation that cannot happen is
//! reported, never silently dropped.** `packages/adapter/src/claude/adapter.ts` states it for
//! `setModel` — it throws rather than no-ops when the SDK build has no `setModel`, because a T0
//! rebind that cannot happen has to become a *reported* T1. Every variant here exists so some
//! caller can tell "it worked" from "it could not".

use std::path::PathBuf;

use thiserror::Error;

pub type Result<T> = std::result::Result<T, ClaudeError>;

/// What is wrong with a working directory, in the two ways worth telling apart.
///
/// Only these two: anything else — a `stat` refused for permissions, an I/O error from a share —
/// leaves the executable as the reported fault, because a diagnosis this code cannot establish is
/// worse than the generic one it replaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CwdProblem {
    /// Nothing is at the path.
    Missing,
    /// Something is, and it is not a directory.
    NotADirectory,
}

impl std::fmt::Display for CwdProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Missing => "does not exist",
            Self::NotADirectory => "is not a directory",
        })
    }
}

#[derive(Debug, Error)]
pub enum ClaudeError {
    /// The executable could not be launched. Carries the path so the message names the thing that
    /// is wrong — this crate never searches, so a bad path is entirely the caller's to fix.
    #[error("could not spawn the Claude Code executable at {path}: {source}")]
    Spawn {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// The working directory did not exist, so nothing could be started in it.
    ///
    /// A distinct variant because the operating system does not distinguish it: `Command::spawn`
    /// reports a directory it could not enter as an error against the **program**, `ENOENT` on POSIX
    /// — the same code as a missing binary — and `ERROR_DIRECTORY` on Windows. Reported as
    /// [`Self::Spawn`], the sentence blamed an executable that was present and working.
    ///
    /// "on this machine" is not padding. A `--machine` spawn names a directory on the *far* machine,
    /// so this arrives when a client on one host named a path shaped for another, and the one fact
    /// that resolves it is whose filesystem was asked.
    ///
    /// [`CwdProblem`] rather than a flat "does not exist", because a path that *is* there and is a
    /// file is a different mistake with a different fix, and answering it with "does not exist" would
    /// replace one false sentence with another. (Raised by an independent review.)
    #[error("the working directory {cwd} {problem} on this machine: {source}")]
    SpawnCwd {
        cwd: PathBuf,
        problem: CwdProblem,
        #[source]
        source: std::io::Error,
    },

    /// The child ended. `stderr_tail` is the last few KiB of its stderr, which in practice is the
    /// only place the *reason* appears — a bad `--model`, a missing credential and an unknown flag
    /// all exit non-zero with the explanation on stderr and nothing on stdout.
    #[error("the Claude Code process exited ({status}){}", format_tail(.stderr_tail))]
    ChildExited { status: String, stderr_tail: String },

    /// The CLI answered a control request with `subtype: "error"`.
    ///
    /// **This is how an unsupported operation surfaces**, and the reason it is a distinct variant
    /// rather than a generic failure. The measured text for a subtype the build does not know is
    /// `<`[`crate::wire::UNSUPPORTED_SUBTYPE_MARKER`]`>: <name>`;
    /// [`ClaudeError::is_unsupported`] matches it, so `set_model` on an older build becomes a
    /// report rather than a no-op.
    ///
    /// `message` is the CLI's own text, carried through verbatim rather than mapped onto a message
    /// of ours. That is deliberate: when the vendor rewords the marker, `is_unsupported` stops
    /// recognising it, and the only thing that makes the resulting report diagnosable is the new
    /// wording appearing in it.
    #[error("Claude Code refused the {subtype} control request: {message}")]
    ControlRequestFailed { subtype: String, message: String },

    /// The child went away with a control request still outstanding.
    ///
    /// Distinct from [`ClaudeError::ChildExited`] so the caller can tell "the session ended" from
    /// "this particular question died with it" — the second is the one that must never hang.
    #[error("the Claude Code process ended before answering the {subtype} control request")]
    ControlRequestAbandoned { subtype: String },

    /// The child stayed alive and never answered a control request within
    /// [`ClaudeOptions::control_timeout`](crate::ClaudeOptions::control_timeout).
    ///
    /// The one outcome the other two cannot express: [`ClaudeError::ControlRequestAbandoned`] needs
    /// the session to end and [`ClaudeError::ControlRequestFailed`] needs the CLI to answer, and the
    /// case this covers is neither — a live child that says nothing, or that says something
    /// unattributable (a `control_response` carrying no `request_id`, a line truncated mid-write).
    /// Before this variant existed that was a permanent silent hang in whatever awaited it.
    ///
    /// **It reports an unanswered request, not an undone one.** Nothing here retracts the frame:
    /// it was queued before the clock started and may be written, and acted on, after this error is
    /// returned. So a caller must treat the operation as *indeterminate* — a timed-out `set_model`
    /// may yet change the model — and must not read it as "the request did not happen". Retracting
    /// it is not on offer: the protocol's only withdrawal frame, `control_cancel_request`, is
    /// modelled here in the inbound direction only (the CLI withdrawing its *own* ask), and nothing
    /// in this crate's recordings shows the binary accepting one from a client.
    ///
    /// **Everything it carries is there to be read in a log.** The subtype says which operation
    /// stalled, the `request_id` is the string to grep the transcript for, and `after` is the bound
    /// actually applied rather than the one a reader assumes is the default. The class this is
    /// sized against is #187 — a session that stayed silent while every status surface said it was
    /// running — where the expensive part was not the fix but working out *what* had gone quiet.
    #[error(
        "Claude Code did not answer the {subtype} control request (request_id {request_id}) \
         within {}s",
        .after.as_secs_f32()
    )]
    ControlRequestTimedOut {
        subtype: String,
        request_id: String,
        after: std::time::Duration,
    },

    /// A permission answer arrived for an id that is not pending.
    ///
    /// Expected, not exceptional: the CLI cancels requests (`control_cancel_request`), and a human
    /// deciding on another machine can lose that race. Reported rather than ignored so the daemon
    /// can close the prompt instead of leaving a dead question on someone's screen.
    #[error("no permission request is pending for {0}")]
    UnknownPermissionRequest(String),

    /// The session has been closed, or its writer has gone away.
    #[error("the Claude Code session is closed")]
    Closed,

    /// A line arrived on stdout that is not JSON at all.
    ///
    /// Kept separate from the drift path in [`crate::wire::Inbound::Unmodelled`], which is for
    /// *valid* JSON we cannot place: a non-JSON line means something is writing to the child's
    /// stdout that is not the protocol, which is a different bug with a different fix.
    #[error("Claude Code emitted a line that is not JSON: {line}")]
    NonJsonLine { line: String },

    #[error("serialization failed: {0}")]
    Json(#[from] serde_json::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl ClaudeError {
    /// Whether this is the CLI saying it does not know the operation at all.
    ///
    /// Matched on the message text because the vendor gives us nothing else: the error response
    /// carries `{subtype:"error", request_id, error:"<string>"}` and no code. Verified text, from a
    /// deliberately bogus subtype sent to a real binary:
    ///
    /// ```text
    /// {"type":"control_response","response":{"subtype":"error","request_id":"bogus-1",
    ///  "error":"Unsupported control request subtype: definitely_not_a_real_subtype"}}
    /// ```
    ///
    /// Substring matching on a vendor string is fragile and is called out in the crate's defect
    /// list. It is still better than the alternatives: treating every control error as
    /// "unsupported" would report a transient failure as a missing capability, and treating none
    /// as unsupported would put us back to the silent no-op the daemon's contract forbids.
    ///
    /// The string itself is [`crate::wire::UNSUPPORTED_SUBTYPE_MARKER`], which is where the reword
    /// risk is documented and where a reword is applied. **A `false` here does not mean "not
    /// unsupported"**; it means the message did not carry that marker, which covers both a
    /// genuinely transient failure and a build that has reworded the marker. Nothing on the wire
    /// distinguishes the two, so a caller must not read `false` as proof of a working capability —
    /// the reason the message is always reported verbatim (see [`Self::ControlRequestFailed`]'s
    /// `Display`) is that the vendor's own text is the only evidence a bug report can carry.
    pub fn is_unsupported(&self) -> bool {
        match self {
            ClaudeError::ControlRequestFailed { message, .. } => {
                message.contains(crate::wire::UNSUPPORTED_SUBTYPE_MARKER)
            }
            _ => false,
        }
    }
}

fn format_tail(tail: &str) -> String {
    let trimmed = tail.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!(". stderr: {trimmed}")
    }
}
