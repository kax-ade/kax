/**
 * Separates what a human typed from the payload the vendor actually sent to the model.
 *
 * A `user` record in a Claude transcript — and a `user_message` event in a Codex rollout — carries
 * the *whole* content of the user turn, and both CLIs inject material into that turn that the
 * person never wrote: agent-completion notices, slash-command markup, local command output,
 * AGENTS.md dumps, interruption markers. Rendered as a right-aligned chat bubble, every one of
 * those reads as human speech.
 *
 * Measured over the real corpus on this machine — 653 Claude transcripts and 673 Codex rollouts,
 * which the old normalizers turned into 1,925 and 2,425 `user_message` events — the injected forms
 * and the number of *events* each one appeared in were:
 *
 *   `<task-notification>…</task-notification>`      211  a sub-agent/background task reporting in
 *   `[Request interrupted by user…]`                132  the human hit escape; the CLI wrote this
 *   `<command-name>/x</command-name>` + friends      67  a slash command the human ran
 *   `<local-command-stdout>…</local-command-stdout>` 67  that command's output, fed back in
 *   `<agents-instructions>…</agents-instructions>`   31  Codex: AGENTS.md, prefixed to a real turn
 *   `<local-command-caveat>…</local-command-caveat>` 17  "ignore the messages below" preamble
 *   `<system-reminder>…</system-reminder>`            0  see below
 *
 * `<system-reminder>` is handled despite never reaching a bubble in this corpus. All 34 of its
 * occurrences in `user` records sit inside `tool_result` blocks, which normalize to `tool_result`
 * events; the only one in a turn's text was in an `isMeta` skill body, dropped upstream. It is the
 * form Claude Code most often appends to a real human turn, though, and stripping it costs nothing
 * — so it is in the table rather than waiting for a version that starts using it that way.
 *
 * Three rules the table is built on:
 *
 *  - **A closed list of measured forms, not "anything tag-shaped".** 1,059 plain human turns in
 *    the corpus contain angle-bracketed text of their own — `<APawn>`, `<float>`, `<YYYY-MM-DD>`,
 *    whole HTML fragments — and a generic tag stripper would eat the person's own words, which is
 *    a worse bug than the one being fixed.
 *  - **Anchored wherever the vendor always puts the form at the start of the payload.** Codex
 *    builds a turn as instructions-then-text, and Claude Code writes slash-command markup as the
 *    entire payload, so those two rules only fire at position 0 and a human quoting them mid-
 *    message keeps their words. The Claude *removal* rules are deliberately unanchored: a
 *    notification landing after a queued human message is exactly the case this exists for.
 *  - **Removal is never loss.** A caller that strips anything keeps the payload verbatim on the
 *    event (`fullText`), so the residual false positive — a human quoting a *balanced*
 *    `<system-reminder>…</system-reminder>` pair, which no turn in the corpus does — costs a
 *    collapsed section of a bubble, not information.
 *
 * `isMeta: true` records (skill bodies, resume nudges, Stop-hook feedback) are not handled here:
 * the Claude normalizer drops them whole, upstream, because the *record* is injected rather than a
 * turn containing an injection.
 */

/**
 * A form injected into a user turn. The value doubles as the `status.phase` a fully-injected turn
 * is reclassified to, so it is snake_case like the phases the transcript normalizers already emit
 * (`compact_boundary`, `local_command`, `thinking`).
 */
export type InjectionKind =
  | "system_reminder"
  | "task_notification"
  | "local_command_caveat"
  | "local_command_stdout"
  | "interrupted"
  | "agents_instructions"
  | "human_side_conversation"
  | "reply_language";

/** One removed span: what it was, and how much of the payload it accounted for. */
export interface InjectedSpan {
  kind: InjectionKind;
  chars: number;
}

export interface HumanInput {
  /** What the person typed. Empty when the payload was injected material end to end. */
  text: string;
  /** Everything removed to get there, in source order. Empty when the turn was all human. */
  injected: InjectedSpan[];
}

interface Rule {
  kind: InjectionKind;
  re: RegExp;
}

interface Match extends InjectedSpan {
  at: number;
}

/**
 * `[\s\S]*?` rather than `.*?`: every one of these blocks spans lines. Non-greedy so that two
 * notifications in one payload are two spans rather than one span swallowing the human's text
 * between them — which is also why a block whose own body contains its closing tag ends early and
 * leaves a fragment behind. That is the better failure: a stray fragment is visible and the
 * payload is on the event, whereas a greedy match silently eats real speech.
 */
const wrapped = (tag: string, anchored = false): RegExp =>
  new RegExp(`${anchored ? "^\\s*" : ""}<${tag}>[\\s\\S]*?<\\/${tag}>`, "g");

/**
 * The reply-language reminder CADRE's daemon appends to a turn when the sender pinned a reply
 * language (#1383). The vendor writes the turn it received into its transcript, so an archive opened
 * here would otherwise show the reminder under every message as though the person had typed it.
 * Anchored to the end and to the reminder's own `Reply in ` wording, so a person quoting the tag
 * elsewhere keeps their text; on a terminal binding it shares the message's line. Matches
 * `crates/cadre-adapter/src/mirror/human_input.rs`.
 */
const REPLY_LANGUAGE_RULE: Rule = { kind: "reply_language", re: /<reply-language>Reply in [^<]*<\/reply-language>\s*$/g };
const SIDE_CONVERSATION_RULE: Rule = { kind: "human_side_conversation", re: wrapped("human-side-conversation") };

const CLAUDE_RULES: readonly Rule[] = [
  { kind: "system_reminder", re: wrapped("system-reminder") },
  { kind: "task_notification", re: wrapped("task-notification") },
  { kind: "local_command_caveat", re: wrapped("local-command-caveat") },
  { kind: "local_command_stdout", re: wrapped("local-command-stdout") },
  // Anchored to the start of the payload rather than matched anywhere in it: a human quoting
  // "[Request interrupted by user]" mid-sentence is writing, not being interrupted. All 132
  // observed markers are the payload's first line, and in every case its only one. `(?![\w-])`
  // keeps the open-ended tail from turning "[Request interrupted by user-facing timeout]" — a
  // sentence a person could plausibly open with — into a marker.
  { kind: "interrupted", re: /^[ \t]*\[Request interrupted by user(?![\w-])[^\]\n]*\][ \t]*(?:\r?\n|$)/g },
  SIDE_CONVERSATION_RULE,
  REPLY_LANGUAGE_RULE,
];

// Anchored: Codex composes the turn as instructions-then-text, and all 31 observed dumps are the
// payload's prefix. Nothing is lost by refusing to strip one from the middle of a person's message.
const CODEX_RULES: readonly Rule[] = [
  { kind: "agents_instructions", re: wrapped("agents-instructions", true) },
  SIDE_CONVERSATION_RULE,
  REPLY_LANGUAGE_RULE,
];

/**
 * The markup Claude Code writes when the human runs a slash command. It is not injected *context*
 * — the person really did type `/model claude-fable-5` — so it is rewritten to that line rather
 * than removed. `<command-message>` is the CLI's own label for the command and carries nothing the
 * name does not; `<command-args>` is routinely empty (a bare `/plugin`) and sometimes multi-line.
 *
 * Anchored to span the *whole* payload, which all 67 observed command turns do. Unanchored, this
 * would rewrite a person quoting the markup in a message of their own and drop the prose around
 * it, since the rewrite keeps only the name and the args.
 */
function readCommandBlock(text: string, tag: "command-name" | "command-message") {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  if (!text.startsWith(open)) return;
  const end = text.indexOf(close, open.length);
  if (end < 0) return;
  return { body: text.slice(open.length, end), rest: text.slice(end + close.length).trimStart() };
}

/**
 * Splits a Claude user-turn payload into what the human typed and what was injected around it.
 *
 * The full payload is never modified in place and never discarded — callers keep it verbatim so a
 * reader debugging an agent can still see precisely what the model received.
 *
 * A payload with nothing in it to strip comes back **identical**, whitespace included: three
 * quarters of all turns are in that case, and `text === full` is what tells a caller there is no
 * second half worth carrying.
 */
export function extractClaudeHumanInput(full: string): HumanInput {
  return extract(rewriteCommandMarkup(full), CLAUDE_RULES);
}

/** The Codex equivalent. See {@link extractClaudeHumanInput}. */
export function extractCodexHumanInput(full: string): HumanInput {
  return extract(full, CODEX_RULES);
}

function rewriteCommandMarkup(full: string): string {
  const payload = full.trim();
  const leadingMessage = readCommandBlock(payload, "command-message");
  const name = readCommandBlock(leadingMessage?.rest ?? payload, "command-name");
  if (!name) return full;

  const message = leadingMessage === undefined ? readCommandBlock(name.rest, "command-message") : undefined;
  const rest = message?.rest ?? name.rest;
  let args = "";
  if (rest) {
    const open = "<command-args>";
    const close = "</command-args>";
    if (!rest.startsWith(open) || !rest.endsWith(close)) return full;
    args = rest.slice(open.length, -close.length).trim();
  }

  const rewritten = [name.body.trim(), args].filter((part) => part.length > 0).join(" ");
  // An empty `<command-name></command-name>` names no command. Rewriting it to "" would leave a
  // turn with no text and nothing classified as injected, which is the one shape that could strand
  // a payload with nowhere to go.
  return rewritten.length === 0 ? full : rewritten;
}

/**
 * Every rule is matched against the *original* payload in one pass, then the surviving segments
 * are spliced back together. Applying the rules one after another to a string each of them
 * shortens would work too, but it makes every offset relative to a different string — so the
 * reported order of `injected` would be wrong whenever two rules interleave.
 */
function extract(full: string, rules: readonly Rule[]): HumanInput {
  const matches = collect(full, rules);
  if (matches.length === 0) return { text: full, injected: [] };

  const kept: string[] = [];
  let cursor = 0;
  for (const m of matches) {
    kept.push(full.slice(cursor, m.at));
    cursor = m.at + m.chars;
  }
  kept.push(full.slice(cursor));

  return {
    text: joinKeptSegments(kept),
    injected: matches.map(({ kind, chars }) => ({ kind, chars })),
  };
}

/**
 * Rejoins the two sides of a removal.
 *
 * A block excised from between two paragraphs strands the blank lines that separated it, and a
 * bubble opening with three blank lines is its own kind of wrong — so a seam that *was* a line
 * break becomes one paragraph break. A seam that was not one is closed exactly:
 * `foo<system-reminder>x</system-reminder>bar` is `foobar`, because inserting a break there would
 * put whitespace into the human's sentence that they never typed. Text away from a seam is never
 * touched, so their own spacing survives.
 */
function joinKeptSegments(kept: readonly string[]): string {
  const parts: string[] = [];
  let gap: string[] = [];
  for (const segment of kept) {
    const start = segment.trimStart();
    gap.push(segment.slice(0, segment.length - start.length));
    if (!start) continue;

    const body = start.trimEnd();
    if (parts.length > 0) {
      parts.push(gap.some((space) => space.includes("\n")) ? "\n\n" : gap.join(""));
    }
    parts.push(body);
    gap = [start.slice(body.length)];
  }
  return parts.join("");
}

function collect(full: string, rules: readonly Rule[]): Match[] {
  const found: Match[] = [];
  for (const { kind, re } of rules) {
    // The rules are module-level `/g` regexes shared across calls; `lastIndex` has to be cleared
    // or a payload can silently skip the first match after a previous one.
    re.lastIndex = 0;
    for (let m = re.exec(full); m !== null; m = re.exec(full)) {
      found.push({ kind, at: m.index, chars: m[0].length });
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }

  found.sort((a, b) => a.at - b.at || b.chars - a.chars);

  // Reduce the matches to disjoint ranges, because splicing overlapping ones would corrupt every
  // offset after the first. A span already covered is skipped — a `<system-reminder>` quoted
  // inside a `<task-notification>`'s `<result>` is part of the notification, not a second
  // injection. One that merely *starts* inside an earlier span is clipped rather than dropped, so
  // a pair of interleaved blocks does not leave the tail of the second one sitting in the bubble.
  const out: Match[] = [];
  let end = 0;
  for (const m of found) {
    const stop = m.at + m.chars;
    if (stop <= end) continue;
    out.push({ kind: m.kind, at: Math.max(m.at, end), chars: stop - Math.max(m.at, end) });
    end = stop;
  }
  return out;
}
