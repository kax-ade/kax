//! The `pty.*` command paths — `manager.ts`'s `ptyAttach` / `ptyInput` / `ptyResize`.
//!
//! Separate from [`crate::ops`] for the reason that file gives for existing at all: one `impl` block
//! per concern, in a crate where the alternative was a 2,000-line file.
//!
//! **Every method here takes the state lock to decide and calls the bridge afterwards**, never the
//! other way round and never both at once. See [`crate::pty::bridge`]'s header for the measured
//! reason.

use cadre_protocol::generated::{PtyAttach, PtyInput, PtyResize, Role};

use crate::manager::{ReplyContext, SessionManager};
use crate::pty::{classify_pty_input, PtyInputKind};
use crate::state::identity_of;

impl SessionManager {
    /// Subscribe a connection to a session's terminal bytes (§7.4).
    ///
    /// Deliberately open to observers: watching is exactly what a read-only role is allowed to do,
    /// and the terminal is a view of the same conversation an observer can already read.
    /// [`Self::pty_input`] is where the role matters.
    ///
    /// The encoding is negotiated here: the client has to ask (`binary: true`), and the connection
    /// has to have registered a genuinely raw byte path. Either missing means base64 `pty.output`,
    /// which is what every client shipped so far speaks.
    pub(crate) fn pty_attach(&self, command: &PtyAttach, ctx: &ReplyContext) {
        let Some(bridge) = self.inner.pty_bridge(&command.session_id) else {
            self.no_terminal(&command.session_id, ctx);
            return;
        };
        let subscriber = self.inner.subscriber_for(ctx, command.binary == Some(true));
        bridge.attach(&ctx.connection_id, subscriber);
    }

    /// A keystroke for the terminal — §7.2 R3, enforced **here** and never in a client.
    ///
    /// Three gates, in the order that makes the refusal informative: a terminal has to exist, the
    /// role has to permit writing, and the writer has to hold the turn. The last one is what closes
    /// the unarbitrated-second-writer hole: when the write channel is raw bytes there is no message
    /// boundary to attribute, so two people typing at once produce one interleaved line that neither
    /// of them wrote.
    ///
    /// **A terminal answering the program is not a person typing**, and the difference is made here
    /// rather than in a client. A terminal view opened to *read* still answers what the TUI asks it;
    /// measured against a real `claude` 2.1.218 in the shipping client, opening one sends
    /// `ESC[1;1R`, `ESC[I`, `ESC[1;1R`, `ESC[I`, `ESC[I` and nothing else — and every gate below
    /// then fired on them, so the reader took the 70-second lease without touching a key. This path
    /// still delivers every byte; what it declines to infer is intent. The role check is *not*
    /// skipped: an observer is read-only whatever the bytes are.
    ///
    /// **One of those answers cannot be judged by its bytes**, which is issue #295: `CSI 1;1R` is a
    /// Cursor Position Report *and* `CSI 1;2R` is modified F3, so shape alone either takes the lease
    /// from every reader or swallows that key for everybody. So a report is a report only if
    /// something asked for it — [`PtyBridge::admit_cursor_reports`] spends one query per answer, and
    /// an answer with no question behind it claims the turn like the keystroke it might be.
    ///
    /// **The query is spent before the role is read, and that is safe only because the ledger is per
    /// connection.** An observer who forges an answer spends a licence that was minted for their own
    /// terminal and is refused the write regardless; nobody else's answer is affected, so the role
    /// check and the turn claim stay in the one lock acquisition they were always in. A *shared*
    /// count would have made this ordering a defect — a read-only participant could spend the query
    /// a genuine reader was about to answer, and that reader would then take the lease.
    ///
    /// [`PtyBridge::admit_cursor_reports`]: crate::pty::PtyBridge::admit_cursor_reports
    pub(crate) async fn pty_input(&self, command: &PtyInput, ctx: &ReplyContext) {
        let delivery = self.inner.with_state(|state| {
            state
                .sessions
                .get(&command.session_id)
                .map(|s| std::sync::Arc::clone(&s.effort))
        });
        let _delivery = match delivery {
            Some(lock) => Some(lock.lock_owned().await),
            None => None,
        };
        if self.inner.with_state(|state| {
            if state.provider_suspended(&command.session_id) {
                state.reply_error(
                    ctx,
                    &command.session_id,
                    "this session is suspended; resume it explicitly",
                    None,
                );
                true
            } else {
                false
            }
        }) {
            return;
        }
        let Some(bridge) = self.inner.pty_bridge(&command.session_id) else {
            self.no_terminal(&command.session_id, ctx);
            return;
        };
        let Some(bytes) = decode_pty_input(&command.data_b64) else {
            // **Refused rather than silently truncated**, which is a divergence: `Buffer.from(…,
            // "base64")` drops junk and delivers whatever was left, so a corrupted paste reaches the
            // terminal as a shorter and different one. The protocol artifact validates the shape at
            // the TypeScript boundary; nothing does here, so the check is here.
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    &command.session_id,
                    "pty.input dataB64 is not base64",
                    None,
                );
            });
            return;
        };
        // Before the state lock, never under it: the bridge's lock and the manager's are never held
        // together (see [`crate::pty::bridge`]).
        let answered = match classify_pty_input(&bytes) {
            PtyInputKind::Keystrokes => false,
            PtyInputKind::Answers { cursor_reports } => {
                bridge.admit_cursor_reports(&ctx.connection_id, cursor_reports)
            }
        };
        let refused = self.inner.with_state(|state| {
            let who = identity_of(ctx, None);
            if state.effective_role(&command.session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &command.session_id, "observer role is read-only", None);
                return true;
            }
            if answered {
                return false;
            }
            // The same identity the role check above used. `pty.input` carries no `userId` to
            // assert, so this is the connection's own either way — passed rather than re-derived so
            // the two can never diverge (issue #148's C7).
            match state.claim_turn(&command.session_id, ctx, who) {
                None => false,
                Some(message) => {
                    state.reply_error(ctx, &command.session_id, &message, None);
                    true
                }
            }
        });
        if !refused {
            if !answered {
                self.inner
                    .with_state(|state| state.invalidate_input(&command.session_id));
            }
            bridge.write(&bytes);
        }
    }

    /// Fit the terminal to the pane of whoever is driving it (§7.3, as amended by `pty.resize`).
    ///
    /// **Two gates, and the second one is the whole multi-viewer answer.** An observer is refused for
    /// the reason they are refused a keystroke — reflowing a TUI is writing to it. Beyond that, the
    /// resize is applied when the turn lease is *free* or *this caller's*, which is deliberately the
    /// same rule that decides who may type: a person working in a terminal shapes the screen they are
    /// working in, and a viewer who is only watching must never reflow a TUI under somebody
    /// mid-sentence.
    ///
    /// **It does not claim the lease**, and that is not an oversight. Claiming on resize would make
    /// *opening a pane* take the keyboard from everyone else — the exact defect
    /// [`is_terminal_report_only`] exists to prevent one layer up, arriving by another door.
    ///
    /// **A refusal raises no error, but it is not silent: the caller is handed the screen as it
    /// actually is.** No notice, because a client only sends this when it believes the rule holds, so
    /// a refusal means it lost a race, and an error per refused resize would put a sentence on the
    /// pane every time a resize observer fired during somebody else's turn. Silence alone would not
    /// do either: a client resizes its **own** renderer before asking, so a refused resize leaves
    /// that renderer on a grid the child never adopted. A snapshot is the sentence "the screen did
    /// not move", in the one language this channel already speaks.
    pub(crate) fn pty_resize(&self, command: &PtyResize, ctx: &ReplyContext) {
        let Some(bridge) = self.inner.pty_bridge(&command.session_id) else {
            return;
        };
        let allowed = self.inner.with_state(|state| {
            let who = identity_of(ctx, None);
            if state.effective_role(&command.session_id, &who.user_id) == Role::Observer {
                return false;
            }
            state
                .turns
                .get(&command.session_id)
                .is_none_or(|turn| turn.holder.user_id == who.user_id)
        });
        // Outside the lock, exactly as every other delivery is: `reply` is a connection's own
        // channel and over the relay it re-enters the manager.
        // `snapshot_for`, not `snapshot`: this screen goes to one connection, and if the child's
        // `ESC[6n` is still in it that connection's emulator will answer — which must not then read
        // as typing (#295).
        let refuse = || (ctx.reply)(bridge.snapshot_for(&ctx.connection_id));
        if !allowed {
            refuse();
            return;
        }
        // `resize` answers whether the channel had a size to change, so a bridge over a channel that
        // does not resize is told no rather than left believing it happened — and no snapshot is
        // broadcast claiming a geometry nothing moved to. The caller is corrected all the same,
        // because it has already resized its own renderer for a change that did not happen.
        if !bridge.resize(command.cols, command.rows) {
            refuse();
            return;
        }
        // Keep the recorded binding describing the process. Read back from the bridge rather than
        // echoed from the request, exactly as spawn and rebind do: the channel is the authority.
        // Left stale, a `{ cols }` rebind would be charged a T1 restart to change nothing.
        let (cols, rows) = (bridge.cols(), bridge.rows());
        self.inner.with_state(|state| {
            if let Some(live) = state.conversation_of.get_mut(&command.session_id) {
                live.binding.cols = Some(cols);
                live.binding.rows = Some(rows);
            }
        });
        // Everyone watching is told, because the screen they are letterboxing against just changed
        // shape and nothing else on this channel would say so.
        bridge.broadcast_snapshot();
    }

    /// The current activity edge, replayed to a connection that just performed a `session.attach`.
    ///
    /// `pty.activity` is edge-triggered and not in the replay buffer, and this is the attach a
    /// **chat-only** view performs — the whole reason the signal exists is so that view never has to
    /// subscribe to the byte stream. Without this replay it would render "idle" for a terminal that
    /// has been working since before it connected, until the next transition contradicted it.
    pub(crate) fn replay_pty_activity(&self, session_id: &str, ctx: &ReplyContext) {
        let Some(bridge) = self.inner.pty_bridge(session_id) else {
            return;
        };
        (ctx.reply)(bridge.activity());
    }

    /// Does this session's current binding run under a terminal? The question `session.input` asks
    /// to decide whether its `send` is a byte write.
    pub(crate) fn has_terminal(&self, session_id: &str) -> bool {
        self.inner.has_pty_bridge(session_id)
    }

    fn no_terminal(&self, session_id: &str, ctx: &ReplyContext) {
        self.inner.with_state(|state| {
            state.reply_error(
                ctx,
                session_id,
                &format!("session {session_id} has no terminal"),
                None,
            );
        });
    }
}

/// `decodePtyInput`, with the leniency removed. See [`SessionManager::pty_input`].
fn decode_pty_input(data_b64: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .ok()
}
