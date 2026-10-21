//! `mirror/human-input.ts` — separating what a human typed from the payload the vendor sent.
//!
//! A `user` record in a Claude transcript — and a `user_message` event in a Codex rollout — carries
//! the *whole* content of the user turn, and both CLIs inject material into that turn that the
//! person never wrote: agent-completion notices, slash-command markup, local command output,
//! AGENTS.md dumps, interruption markers. Rendered as a right-aligned chat bubble, every one of
//! those reads as human speech.
//!
//! Measured over the real corpus — 653 Claude transcripts and 673 Codex rollouts, which the old
//! normalizers turned into 1,925 and 2,425 `user_message` events — the injected forms and the
//! number of *events* each appeared in were:
//!
//! ```text
//! <task-notification>…</task-notification>       211  a sub-agent/background task reporting in
//! [Request interrupted by user…]                 132  the human hit escape; the CLI wrote this
//! <command-name>/x</command-name> + friends       67  a slash command the human ran
//! <local-command-stdout>…</local-command-stdout>  67  that command's output, fed back in
//! <agents-instructions>…</agents-instructions>    31  Codex: AGENTS.md, prefixed to a real turn
//! <local-command-caveat>…</local-command-caveat>  17  "ignore the messages below" preamble
//! <system-reminder>…</system-reminder>             0  see below
//! ```
//!
//! `<system-reminder>` is handled despite never reaching a bubble in that corpus: all 34 of its
//! occurrences in `user` records sit inside `tool_result` blocks. It is the form Claude Code most
//! often appends to a real human turn, and stripping it costs nothing.
//!
//! Three rules the table is built on:
//!
//! - **A closed list of measured forms, not "anything tag-shaped".** 1,059 plain human turns in the
//!   corpus contain angle-bracketed text of their own — `<APawn>`, `<float>`, `<YYYY-MM-DD>`, whole
//!   HTML fragments — and a generic tag stripper would eat the person's own words, which is a worse
//!   bug than the one being fixed.
//! - **Anchored wherever the vendor always puts the form at the start of the payload.** Codex builds
//!   a turn as instructions-then-text and Claude Code writes slash-command markup as the entire
//!   payload, so those rules only fire at position 0. The Claude *removal* rules are deliberately
//!   unanchored: a notification landing after a queued human message is exactly the case this exists
//!   for.
//! - **Removal is never loss.** A caller that strips anything keeps the payload verbatim on the
//!   event (`fullText`).
//!
//! # Two deviations from the TypeScript, both stated rather than absorbed
//!
//! **No lookahead.** The `interrupted` rule is written `\[Request interrupted by user(?![\w-])…`
//! and the `regex` crate has no lookahead by design. Rather than take `fancy-regex` (a second
//! engine, with backtracking, for one assertion) the negative lookahead is *checked in code* on the
//! captured tail — see [`INTERRUPTED`]. The behaviour is identical and it is asserted by the same
//! case the TypeScript records: `[Request interrupted by user-facing timeout]` is a sentence a
//! person could open with, and it must survive.
//!
//! **`chars` counts Unicode scalar values, not UTF-16 code units.** JavaScript's `String.length` is
//! the latter, so an emoji inside a removed span is 2 there and 1 here. The field is a display
//! quantity ("how much of the payload this accounted for") and nothing downstream indexes with it,
//! so the difference is reported rather than papered over with a surrogate-pair count.

use std::sync::OnceLock;

use regex::Regex;

/// A form injected into a user turn. The value doubles as the `status.phase` a fully-injected turn
/// is reclassified to, so it is snake_case like the phases the transcript normalizers already emit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InjectionKind {
    SystemReminder,
    TaskNotification,
    LocalCommandCaveat,
    LocalCommandStdout,
    Interrupted,
    AgentsInstructions,
    /// The held human exchange CADRE folds into a turn (`cadre-daemon`'s `mentions.rs`).
    ///
    /// **The one kind CADRE injects rather than strips**, and it is here because a `pty` binding
    /// gives it nowhere else to be: the vendor CLI writes the turn to its own transcript, so the
    /// wrapper comes back through the tail as though the human had typed it. Stripping it here is
    /// what keeps the chat bubble showing what the person actually wrote — and, because
    /// `Session::attributed` matches a parked author against the *post-strip* text, it is also what
    /// keeps a flushed turn attributed to its sender instead of to nobody.
    HumanSideConversation,
    /// The reply-language reminder CADRE appends to a turn (`cadre-daemon`'s `reply_language.rs`,
    /// #1383). Injected rather than stripped by the vendor, like [`Self::HumanSideConversation`],
    /// and here for the same reason: the vendor writes the turn it received into its own
    /// transcript, so a conversation rebuilt from that file — and every `pty` turn — would
    /// otherwise show the reminder as though the person had typed it.
    ReplyLanguage,
}

impl InjectionKind {
    /// The wire spelling. Matched to `mirror/human-input.ts`'s `InjectionKind` union exactly,
    /// because a client renders the string and a `status.phase` of `taskNotification` would be a
    /// phase nothing recognises.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SystemReminder => "system_reminder",
            Self::TaskNotification => "task_notification",
            Self::LocalCommandCaveat => "local_command_caveat",
            Self::LocalCommandStdout => "local_command_stdout",
            Self::Interrupted => "interrupted",
            Self::AgentsInstructions => "agents_instructions",
            Self::HumanSideConversation => "human_side_conversation",
            Self::ReplyLanguage => "reply_language",
        }
    }
}

/// One removed span: what it was, and how much of the payload it accounted for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InjectedSpan {
    pub kind: InjectionKind,
    pub chars: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HumanInput {
    /// What the person typed. Empty when the payload was injected material end to end.
    pub text: String,
    /// Everything removed to get there, in source order. Empty when the turn was all human.
    pub injected: Vec<InjectedSpan>,
}

/// `<tag>…</tag>`, spanning lines, non-greedy.
///
/// `(?s)` rather than `[\s\S]`: every one of these blocks spans lines. Non-greedy so that two
/// notifications in one payload are two spans rather than one span swallowing the human's text
/// between them — which is also why a block whose own body contains its closing tag ends early and
/// leaves a fragment behind. That is the better failure: a stray fragment is visible and the
/// payload is on the event, whereas a greedy match silently eats real speech.
fn wrapped(tag: &str, anchored: bool) -> Regex {
    let anchor = if anchored { r"^\s*" } else { "" };
    Regex::new(&format!(r"(?s){anchor}<{tag}>.*?</{tag}>")).expect("static pattern")
}

/// The interruption marker, **without** its negative lookahead.
///
/// The TypeScript is `^[ \t]*\[Request interrupted by user(?![\w-])[^\]\n]*\][ \t]*(?:\r?\n|$)`.
/// Here the tail after `user` is captured and the lookahead is applied to it by
/// [`interrupted_matches`]. Anchored to the start of the payload rather than matched anywhere in
/// it: a human quoting "[Request interrupted by user]" mid-sentence is writing, not being
/// interrupted. All 132 observed markers are the payload's first line.
fn interrupted() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[ \t]*\[Request interrupted by user([^\]\n]*)\][ \t]*(?:\r?\n|$)")
            .expect("static pattern")
    })
}

/// The rule name used in the doc comment above, exported so the lookahead deviation is greppable.
pub const INTERRUPTED: &str = "[Request interrupted by user…]";

/// The markup Claude Code writes when the human runs a slash command.
///
/// Not injected *context* — the person really did type `/model claude-fable-5` — so it is
/// rewritten to that line rather than removed. `<command-message>` is the CLI's own label and
/// carries nothing the name does not; `<command-args>` is routinely empty (a bare `/plugin`) and
/// sometimes multi-line.
///
/// Anchored to span the *whole* payload, which all 67 observed command turns do. Unanchored, this
/// would rewrite a person quoting the markup in a message of their own and drop the prose around
/// it, since the rewrite keeps only the name and the args.
fn command_markup() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"(?s)^\s*<command-name>(.*?)</command-name>",
            r"(?:\s*<command-message>.*?</command-message>)?",
            r"(?:\s*<command-args>(.*?)</command-args>)?\s*$",
        ))
        .expect("static pattern")
    })
}

struct Rule {
    kind: InjectionKind,
    re: Regex,
}

fn claude_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            Rule {
                kind: InjectionKind::SystemReminder,
                re: wrapped("system-reminder", false),
            },
            Rule {
                kind: InjectionKind::TaskNotification,
                re: wrapped("task-notification", false),
            },
            Rule {
                kind: InjectionKind::LocalCommandCaveat,
                re: wrapped("local-command-caveat", false),
            },
            Rule {
                kind: InjectionKind::LocalCommandStdout,
                re: wrapped("local-command-stdout", false),
            },
            side_conversation_rule(),
            reply_language_rule(),
        ]
    })
}

/// The reply-language reminder, stripped for both vendors.
///
/// **Anchored to the end, and to the reminder's own wording.** The daemon appends it after
/// everything the turn carries (on a `pty` binding, on the same line), and its body always starts
/// `Reply in ` and contains no `<` (`reply_language::sanitize` removes them). A person who quotes
/// `<reply-language>…</reply-language>` in their own message — anywhere else, or with other words —
/// keeps it: a generic tag match would delete their text.
fn reply_language_rule() -> Rule {
    static RE: OnceLock<Regex> = OnceLock::new();
    Rule {
        kind: InjectionKind::ReplyLanguage,
        re: RE
            .get_or_init(|| {
                Regex::new(r"<reply-language>Reply in [^<]*</reply-language>\s*\z")
                    .expect("static pattern")
            })
            .clone(),
    }
}

/// CADRE's own wrapper, stripped for both vendors.
///
/// Unanchored, unlike Codex's instruction dump: the carry is a *prefix* on the `sdk` path, but on the
/// `pty` path it is typed into a live prompt that may already hold text, so it can legitimately land
/// mid-payload. Shared by both rule tables because the daemon injects it without caring which vendor
/// is behind the binding.
fn side_conversation_rule() -> Rule {
    Rule {
        kind: InjectionKind::HumanSideConversation,
        re: wrapped("human-side-conversation", false),
    }
}

/// Anchored: Codex composes the turn as instructions-then-text, and all 31 observed dumps are the
/// payload's prefix. Nothing is lost by refusing to strip one from the middle of a person's message.
fn codex_rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            Rule {
                kind: InjectionKind::AgentsInstructions,
                re: wrapped("agents-instructions", true),
            },
            side_conversation_rule(),
            reply_language_rule(),
        ]
    })
}

/// Splits a Claude user-turn payload into what the human typed and what was injected around it.
///
/// A payload with nothing in it to strip comes back **identical**, whitespace included: three
/// quarters of all turns are in that case, and `text == full` is what tells a caller there is no
/// second half worth carrying.
#[must_use]
pub fn extract_claude_human_input(full: &str) -> HumanInput {
    let rewritten = rewrite_command_markup(full);
    extract(&rewritten, claude_rules(), true)
}

/// The Codex equivalent. See [`extract_claude_human_input`].
#[must_use]
pub fn extract_codex_human_input(full: &str) -> HumanInput {
    extract(full, codex_rules(), false)
}

fn rewrite_command_markup(full: &str) -> String {
    if !full.contains("<command-name>") {
        return full.to_string();
    }
    let Some(caps) = command_markup().captures(full) else {
        return full.to_string();
    };
    let name = caps.get(1).map_or("", |m| m.as_str()).trim();
    let args = caps.get(2).map_or("", |m| m.as_str()).trim();
    let parts: Vec<&str> = [name, args].into_iter().filter(|p| !p.is_empty()).collect();
    let rewritten = parts.join(" ");
    // An empty `<command-name></command-name>` names no command. Rewriting it to "" would leave a
    // turn with no text and nothing classified as injected, which is the one shape that could
    // strand a payload with nowhere to go.
    if rewritten.is_empty() {
        full.to_string()
    } else {
        rewritten
    }
}

struct Match {
    kind: InjectionKind,
    at: usize,
    len: usize,
}

/// Every rule is matched against the *original* payload in one pass, then the surviving segments
/// are spliced back together. Applying the rules one after another to a string each of them
/// shortens would work too, but it makes every offset relative to a different string — so the
/// reported order of `injected` would be wrong whenever two rules interleave.
fn extract(full: &str, rules: &[Rule], with_interrupted: bool) -> HumanInput {
    let matches = collect(full, rules, with_interrupted);
    if matches.is_empty() {
        return HumanInput {
            text: full.to_string(),
            injected: Vec::new(),
        };
    }

    let mut kept: Vec<&str> = Vec::with_capacity(matches.len() + 1);
    let mut cursor = 0usize;
    for m in &matches {
        kept.push(&full[cursor..m.at]);
        cursor = m.at + m.len;
    }
    kept.push(&full[cursor..]);

    let mut text = kept[0].to_string();
    for right in &kept[1..] {
        text = join_across_seam(&text, right);
    }

    HumanInput {
        text: text.trim().to_string(),
        injected: matches
            .iter()
            .map(|m| InjectedSpan {
                kind: m.kind,
                chars: full[m.at..m.at + m.len].chars().count(),
            })
            .collect(),
    }
}

/// Rejoins the two sides of a removal.
///
/// A block excised from between two paragraphs strands the blank lines that separated it, and a
/// bubble opening with three blank lines is its own kind of wrong — so a seam that *was* a line
/// break becomes one paragraph break. A seam that was not one is closed exactly:
/// `foo<system-reminder>x</system-reminder>bar` is `foobar`, because inserting a break there would
/// put whitespace into the human's sentence that they never typed. Text away from a seam is never
/// touched, so their own spacing survives.
fn join_across_seam(left: &str, right: &str) -> String {
    let body_len = left.trim_end().len();
    let tail = &left[body_len..];
    let head_len = right.len() - right.trim_start().len();
    let head = &right[..head_len];
    if !tail.contains('\n') && !head.contains('\n') {
        return format!("{left}{right}");
    }
    format!("{}\n\n{}", &left[..body_len], &right[head_len..])
}

fn collect(full: &str, rules: &[Rule], with_interrupted: bool) -> Vec<Match> {
    let mut found: Vec<Match> = Vec::new();
    for rule in rules {
        for m in rule.re.find_iter(full) {
            found.push(Match {
                kind: rule.kind,
                at: m.start(),
                len: m.len(),
            });
        }
    }
    if with_interrupted {
        found.extend(interrupted_matches(full));
    }

    // Order by position; on a tie the longer span wins, so an outer block is chosen over a shorter
    // one starting at the same offset.
    found.sort_by(|a, b| a.at.cmp(&b.at).then(b.len.cmp(&a.len)));

    // Reduce to disjoint ranges, because splicing overlapping ones would corrupt every offset
    // after the first. A span already covered is skipped — a `<system-reminder>` quoted inside a
    // `<task-notification>`'s `<result>` is part of the notification, not a second injection. One
    // that merely *starts* inside an earlier span is clipped rather than dropped, so a pair of
    // interleaved blocks does not leave the tail of the second one sitting in the bubble.
    let mut out: Vec<Match> = Vec::new();
    let mut end = 0usize;
    for m in found {
        let stop = m.at + m.len;
        if stop <= end {
            continue;
        }
        let at = m.at.max(end);
        // Clipping must land on a character boundary or the slice below panics. A clip that would
        // split a multi-byte character is walked forward to the next boundary; the alternative
        // (dropping the span) puts the tail of an injected block back into the bubble.
        let at = next_boundary(full, at);
        if stop <= at {
            continue;
        }
        out.push(Match {
            kind: m.kind,
            at,
            len: stop - at,
        });
        end = stop;
    }
    out
}

fn next_boundary(text: &str, mut index: usize) -> usize {
    while index < text.len() && !text.is_char_boundary(index) {
        index += 1;
    }
    index
}

/// The `interrupted` rule, with its lookahead applied in code. See the module header.
fn interrupted_matches(full: &str) -> Vec<Match> {
    let Some(caps) = interrupted().captures(full) else {
        return Vec::new();
    };
    let tail = caps.get(1).map_or("", |m| m.as_str());
    // `(?![\w-])`: the character *immediately* after `user` may not continue a word.
    // `[Request interrupted by user-facing timeout]` is a sentence a person could plausibly open
    // with, and it is not a marker.
    if let Some(next) = tail.chars().next() {
        if next.is_alphanumeric() || next == '_' || next == '-' {
            return Vec::new();
        }
    }
    let whole = caps.get(0).expect("group 0 always exists");
    vec![Match {
        kind: InjectionKind::Interrupted,
        at: whole.start(),
        len: whole.len(),
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_turn_comes_back_byte_identical() {
        // Three quarters of all turns. `text == full` is the caller's signal that there is no
        // second half worth carrying, so any normalisation here would cost every one of them a
        // `fullText`.
        let full = "  hello\n\n  world  ";
        let out = extract_claude_human_input(full);
        assert_eq!(out.text, full);
        assert!(out.injected.is_empty());
    }

    #[test]
    fn a_human_turn_containing_angle_brackets_is_untouched() {
        // The reason this is a closed list rather than a tag stripper: 1,059 real turns look like
        // this, and a generic stripper eats the person's own words.
        let full = "does <APawn> work with <float> before <YYYY-MM-DD>?";
        assert_eq!(extract_claude_human_input(full).text, full);
    }

    #[test]
    fn a_notification_is_removed_and_reported() {
        let full = "ok\n\n<task-notification>agent done</task-notification>\n\nthanks";
        let out = extract_claude_human_input(full);
        assert_eq!(out.text, "ok\n\nthanks");
        assert_eq!(out.injected.len(), 1);
        assert_eq!(out.injected[0].kind, InjectionKind::TaskNotification);
    }

    #[test]
    fn a_seam_without_a_line_break_is_closed_exactly() {
        // Inserting a paragraph break here would put whitespace into the human's sentence.
        let out = extract_claude_human_input("foo<system-reminder>x</system-reminder>bar");
        assert_eq!(out.text, "foobar");
    }

    #[test]
    fn an_entirely_injected_payload_leaves_no_text() {
        let out = extract_claude_human_input("<task-notification>done</task-notification>");
        assert!(out.text.is_empty());
        assert_eq!(out.injected[0].kind, InjectionKind::TaskNotification);
    }

    #[test]
    fn the_interruption_marker_is_only_a_marker_at_the_start() {
        let out = extract_claude_human_input("[Request interrupted by user]\nkeep going");
        assert_eq!(out.text, "keep going");
        assert_eq!(out.injected[0].kind, InjectionKind::Interrupted);

        // Quoted mid-sentence, the person is writing, not being interrupted.
        let quoted = "the log said [Request interrupted by user] which is odd";
        assert_eq!(extract_claude_human_input(quoted).text, quoted);
    }

    #[test]
    fn the_lookahead_case_survives_without_a_lookahead_engine() {
        // The exact case `(?![\w-])` exists for, and the reason this port checks the tail in code
        // rather than taking a backtracking regex engine.
        let full = "[Request interrupted by user-facing timeout] happened again";
        assert_eq!(extract_claude_human_input(full).text, full);
        assert!(extract_claude_human_input(full).injected.is_empty());
    }

    #[test]
    fn two_notifications_are_two_spans_not_one_swallowing_the_middle() {
        // What non-greedy buys. A greedy match would eat "keep this".
        let full = "<task-notification>a</task-notification>keep this<task-notification>b</task-notification>";
        let out = extract_claude_human_input(full);
        assert_eq!(out.text, "keep this");
        assert_eq!(out.injected.len(), 2);
    }

    #[test]
    fn a_reminder_quoted_inside_a_notification_is_one_injection_not_two() {
        // Overlap resolution: the inner span is already covered, so splicing it again would
        // corrupt every offset after it.
        let full =
            "<task-notification>see <system-reminder>x</system-reminder></task-notification>";
        let out = extract_claude_human_input(full);
        assert_eq!(out.injected.len(), 1);
        assert_eq!(out.injected[0].kind, InjectionKind::TaskNotification);
        assert!(out.text.is_empty());
    }

    #[test]
    fn slash_command_markup_is_rewritten_to_the_line_the_human_typed() {
        // Rewritten rather than removed: the person really did type this.
        let full = "<command-name>/model</command-name><command-message>model</command-message>\
                    <command-args>claude-fable-5</command-args>";
        let out = extract_claude_human_input(full);
        assert_eq!(out.text, "/model claude-fable-5");
        assert!(
            out.injected.is_empty(),
            "a command is speech, not an injection"
        );
    }

    #[test]
    fn an_empty_command_name_leaves_the_payload_alone() {
        // The one shape that could strand a payload with nowhere to go: no text and nothing
        // classified as injected.
        let full = "<command-name></command-name>";
        assert_eq!(extract_claude_human_input(full).text, full);
    }

    #[test]
    fn codex_strips_an_agents_dump_only_from_the_prefix() {
        let full = "<agents-instructions>everything</agents-instructions>\n\nrun the tests";
        let out = extract_codex_human_input(full);
        assert_eq!(out.text, "run the tests");
        assert_eq!(out.injected[0].kind, InjectionKind::AgentsInstructions);

        let mid = "see <agents-instructions>x</agents-instructions> above";
        assert_eq!(extract_codex_human_input(mid).text, mid);
    }

    #[test]
    fn both_vendors_strip_cadres_own_side_conversation_wrapper() {
        // The `pty` path's whole correctness rests on this. The daemon types the wrapper into the
        // CLI's prompt, the CLI writes it to its own transcript, and the tail reads it back — so
        // without this rule the chat bubble shows CADRE's preamble as the human's words, and
        // `Session::attributed` (which matches a parked author against the *post-strip* text) fails
        // to find the sender and the turn is drawn as nobody's.
        let full = "<human-side-conversation>\ncontext\nAlice -> @Bob: hi\n</human-side-conversation>\nok, deploy";
        let claude = extract_claude_human_input(full);
        assert_eq!(claude.text, "ok, deploy");
        assert_eq!(
            claude.injected[0].kind,
            InjectionKind::HumanSideConversation
        );

        let codex = extract_codex_human_input(full);
        assert_eq!(codex.text, "ok, deploy");
        assert_eq!(codex.injected[0].kind, InjectionKind::HumanSideConversation);
    }

    #[test]
    fn both_vendors_strip_cadres_reply_language_reminder_in_either_binding_shape() {
        // #1383. The `sdk` shape: a paragraph after the message. Without this rule a conversation
        // rebuilt from the vendor's transcript shows the reminder under every message the person
        // sent, attributed to them.
        let sdk = "继续\n\n<reply-language>Reply in Simplified Chinese.</reply-language>";
        for out in [
            extract_claude_human_input(sdk),
            extract_codex_human_input(sdk),
        ] {
            assert_eq!(out.text, "继续");
            assert_eq!(out.injected.len(), 1);
            assert_eq!(out.injected[0].kind, InjectionKind::ReplyLanguage);
            assert_eq!(out.injected[0].kind.as_str(), "reply_language");
        }
        // The `pty` shape: typed on the same line, since a newline would submit the prompt. The
        // stripped text must be exactly what was typed — `Session::attributed` matches on it.
        let pty = "fix it <reply-language>Reply in Simplified Chinese.</reply-language>";
        assert_eq!(extract_claude_human_input(pty).text, "fix it");
        assert_eq!(extract_codex_human_input(pty).text, "fix it");
        // A person's own markup is theirs: not the reminder's wording, or not at the end.
        let quoted = "Explain <reply-language>French</reply-language> in this XML";
        assert_eq!(extract_claude_human_input(quoted).text, quoted);
        let mid = "a <reply-language>Reply in X.</reply-language> b";
        assert_eq!(extract_codex_human_input(mid).text, mid);
    }

    #[test]
    fn the_single_line_pty_carry_is_stripped_too() {
        // `carry_line` replaces newlines with `¶` so the CLI prompt is not submitted early, which
        // means this rule has to match a wrapper with no newlines in it at all.
        let full = "<human-side-conversation>¶context¶Alice -> @Bob: hi¶</human-side-conversation> ok, deploy";
        let out = extract_claude_human_input(full);
        assert_eq!(out.text, "ok, deploy");
        assert_eq!(out.injected[0].kind, InjectionKind::HumanSideConversation);
    }

    #[test]
    fn a_multibyte_payload_does_not_panic_and_counts_scalars() {
        // Byte offsets with a clipped span are the panic risk; the reported `chars` is the
        // documented deviation.
        let full = "héllo<system-reminder>ünïcode</system-reminder>wörld";
        let out = extract_claude_human_input(full);
        assert_eq!(out.text, "héllowörld");
        assert_eq!(
            out.injected[0].chars,
            "<system-reminder>ünïcode</system-reminder>".chars().count()
        );
    }

    #[test]
    fn injection_kinds_spell_themselves_the_way_the_wire_does() {
        // These strings become `status.phase` for a fully-injected turn, so a rename here is a
        // phase no client recognises.
        assert_eq!(
            InjectionKind::TaskNotification.as_str(),
            "task_notification"
        );
        assert_eq!(
            InjectionKind::AgentsInstructions.as_str(),
            "agents_instructions"
        );
    }
}
