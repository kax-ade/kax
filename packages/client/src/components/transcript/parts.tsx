import { useId, useMemo, useState, type ReactNode } from "react";
import { useAuiState } from "@assistant-ui/react";
import type {
  DataMessagePartComponent,
  TextMessagePartComponent,
  ToolCallMessagePartProps,
} from "@assistant-ui/react";
import type { MentionRef } from "@cadre/protocol";
import { useLocale, useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { MarkdownContent } from "../markdown/Markdown.js";
import { HeldNotice, MentionedText } from "./MentionedText.js";
import { outputLines, resultText, toolHeadline } from "./tool-line.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { useViewer } from "./viewer.js";
import {
  DATA_PART,
  UNKNOWN_TOOL_NAME,
  type CadreApprovalResolvedData,
  type CadreAuthor,
  type CadreBindingChangedData,
  type CadreErrorData,
  type CadrePermissionRequestData,
  type CadrePermissionWithdrawnData,
  type CadrePlanData,
  type CadreSentPayload,
  type CadreStatusData,
  type CadreThinkingData,
  type CadreTimeDividerData,
  type CadreTranscriptLineData,
  type CadreUnknownData,
} from "./convert.js";
import { dataPartName } from "./rounds.js";
import { PLAN_MARK, planProgress } from "./board.js";

/**
 * Renderers for every part the converter emits (spec §8.1).
 *
 * assistant-ui renders `text` and `tool-call` through slots and **everything else through
 * nothing at all**: a `data-*` part with no entry in `components.data.by_name` is silently
 * dropped, as is `metadata.custom.author`. So this file is not decoration - it is the other half
 * of `convert.ts`, and `DATA_COMPONENTS` is derived from `DATA_PART` rather than hand-keyed so a
 * new converter part type fails the build instead of vanishing from the transcript.
 *
 * The look is a chat: speech in bubbles, machinery underneath it, everything else a quiet aside.
 *
 * - **Speech is a bubble.** Human turns fill with `primary` on the right when they are the
 *   reader's own, sit on the left in a 25% `primary` tint under a name when they belong to another
 *   person in the session, and the agent gets a neutral `accent` wash on the left. Three fills,
 *   no outlines: humans are the brand colour at two strengths, the agent is not a human colour at
 *   all, and the reader's own turn is the only solid one.
 *
 *   Both of the quiet two are **translucent**, and that is the constraint that picks them. A
 *   transcript is rendered onto `--card` in the buddy layout and onto `--background` in the
 *   workbench one, so no opaque token is one step in from *both*. When this was written that was
 *   dramatic: `bg-muted` **was** `--card`, because `theme/resolve.ts` collapsed `--muted`,
 *   `--accent`, `--card` and `--secondary` onto one `surface` value. Three of those four are
 *   derived now (#457, #462, #513) and `bg-muted` is measured to clear *both* surfaces - so the
 *   invisible-on-one half of this argument is gone. What survives is weaker and still decides it: an
 *   opaque fill is derived by washing **one** of the two surfaces, so it sits nearer that one, and a
 *   bubble drawn with it would read as a different depth in the buddy layout than in the workbench.
 *   A wash has no such asymmetry by construction. That is how these values happen to be built rather
 *   than a floor the resolver promises, and it is enough. The outlines used to cover the older,
 *   coarser problem - the fills were already invisible on one of the two surfaces and the ring was
 *   doing the work. With the rings gone the fills have to composite instead.
 * - **Tool calls and results are not speech.** They stay on the agent's side, directly under its
 *   bubble, monospace and collapsible - output to be read, not something anyone said.
 * - **`data-*` parts are asides.** Status, errors, permission notices and the rest are centred,
 *   small and muted, so they read as marginalia between turns rather than as turns.
 *
 * One thing every part must respect: the *message* component supplies alignment (a flex column,
 * `items-start` or `items-end`), and each part draws its own box. assistant-ui gives us no seam
 * between a message and its parts, and a single chunked assistant message routinely mixes text,
 * tool calls and status - so a bubble drawn once around the whole message would have to swallow
 * all three.
 *
 * Colour note: an opacity modifier on these tokens used to emit *no rule at all* - they are bare
 * `var(--x)` and Tailwind 3 could not inject an alpha into a var - so `bg-primary/25` would once
 * have been silently invisible here. `tailwind.config.js` emits `color-mix()` for the modifier
 * now, which is what makes the two washes above expressible; a wash *of the surface token* is
 * still the wrong tool, because 25% of a colour that already equals the pane is nothing.
 *
 * The strength is measured, not chosen: at 15% the other human and the agent separated by 11-18
 * of 255 in their widest channel and 1.02-1.05 in contrast across the six built-in theme/mode
 * pairs - a difference carried almost entirely by hue, and thinnest in Warm Refined where both
 * washes are warm. 25% doubles it to 21-41 and 1.08-1.20 while still reading as a tint rather than
 * a fill. `e2e/scenarios.spec.ts` holds the composited pair apart, not just the declarations.
 */

/** `fromThreadMessageLike` strips the `data-` prefix; `by_name` matches the remainder. */
function partName(type: `data-${string}`): string {
  return type.slice("data-".length);
}

/** Longer payloads start collapsed. Same threshold the hand-written transcript used. */
const DETAIL_THRESHOLD = 200;

/**
 * The measure a bubble wraps at: **the pane it is in, less a gutter.**
 *
 * This was `min(36.75rem, 80%)` — a fixed reading measure of about 75 characters, capped at 80% of
 * the pane. That is the right rule for a column of prose and the wrong one here, because a
 * transcript is mostly *code*: diffs, command lines, stack traces and tool output, none of which
 * reflows kindly and all of which was being wrapped at 588px inside a pane three times that wide.
 * The width now follows the pane, which is the better authority — it is the thing the reader sized.
 *
 * `2rem` is the gutter, and it is what keeps a left/right conversation legible: a turn running the
 * full width would leave no edge for the eye to tell "mine" from "theirs" by, which is the job the
 * old `80%` was doing. Small and fixed rather than proportional, so a wide pane spends its extra
 * pixels on content instead of on margin.
 *
 * **The `ch`-versus-`rem` history this replaces is worth keeping**, because it is why no future
 * version of this should reach for `ch` again (#38). `ch` is not a font-*size* unit, it is a
 * glyph-*metric* one: the advance of "0" in whichever font the element is painting with at that
 * moment. Webfonts arrive after first paint, so the same declaration on the same element measured
 * 525px in the fallback face and 588px once `Hanken Grotesk` landed — every bubble widened by 63px
 * when the fonts settled, and a prompt expanded across that boundary opened wider than the preview
 * it replaced. A percentage of the pane has no such trap: it is settled before first paint and does
 * not move when a font arrives.
 */
/*
  **The 2rem inset is gone, and the pane's own padding replaced it.** `ThreadPrimitive.Viewport` now
  carries `padding-inline: max(1rem,5%)`, which is the margin requirement 1 asks for and is measured
  against the *pane* rather than the window (percentage padding resolves against the containing
  block). Keeping an inset here as well would take the column in twice — once for the margin and once
  for a measure that no longer has a job — and requirement 2 wants exactly one: every message,
  human or agent, bounded by `panel − 2 × margin`.

  Still a `max-` rather than a `w-full`, because that is what lets a human turn keep hugging its
  content. See `TranscriptUserText`.
*/
const MEASURE = "max-w-full";

/**
 * The measure for a box that is indented under one, **and the width it actually takes.**
 *
 * The tool block sits `ml-2` in from the agent's bubble, so the plain measure would let it end past
 * the speech it belongs to — machinery outdenting its own turn. The indent comes out of the measure,
 * which is what `calc(100% - 0.5rem)` is: `ml-2` in on the left, flush with the column on the right.
 *
 * **It was `2.5rem`, and that was 2rem of nothing.** The extra came from an older layout where the
 * measure carried its own inset; with that gone it was just 32px of margin nobody asked for, on the
 * one kind of row whose content is least willing to wrap.
 *
 * **`w-full` is the other half, and it is what the narrow rows were missing.** `AssistantMessage` is
 * a flex column with `items-start`, so every child is shrink-to-fit: a tool row was exactly as wide
 * as its own truncated headline and no wider, which on a wide pane left a 500px strip of machinery
 * floating in a 2000px column with the answer beside it running the full width. A `max-w` cannot fix
 * that — it is a ceiling, and the row was nowhere near it. Stretching is what makes a tool block use
 * the pane the reader sized.
 *
 * Written as literals rather than composed from `MEASURE`, because Tailwind extracts class names
 * from the source text and never sees an interpolated one.
 */
const INDENTED_MEASURE = "w-full max-w-[calc(100%-0.5rem)]";

const BUBBLE = `${MEASURE} whitespace-pre-wrap break-words rounded-lg px-3 py-2 text-sm leading-relaxed`;

/**
 * Make `prose` inside a filled bubble use **the bubble's** text colour instead of the page's.
 *
 * `@tailwindcss/typography` does not inherit: it sets `color: var(--tw-prose-body)` on the body copy
 * and a matching var on every other element it styles, all of them resolved from the *page's*
 * foreground token. So a turn drawn on `bg-primary` with `text-primary-foreground` got that colour
 * only until the markdown renderer mounted, and then went back to page-foreground — black text on a
 * saturated accent fill in every light theme, which is the "the background is too dark, the text is
 * black" defect. It was invisible in a dark theme by coincidence: there the page foreground is
 * near-white, which is what the bubble wanted anyway.
 *
 * `currentColor` rather than naming `--primary-foreground`, because this is applied to the wrapper
 * *inside* the bubble and the bubble is the thing that has already decided. That keeps one colour
 * decision in one place and makes the class reusable by the other fill if it ever needs it.
 *
 * Spelled out var by var rather than reached for with `prose-invert`: invert swaps in prose's own
 * dark palette, which is a second set of hard-coded greys and would fight the six runtime themes for
 * exactly the reason `Markdown.tsx` refuses `dark:prose-invert`.
 *
 * **`code` and `pre` are deliberately not in this list.** They carry their own surface *and* their
 * own `text-foreground` (see `Markdown.tsx`), so a code chip stays a legible chip on its own fill
 * rather than becoming near-invisible accent-coloured text on it.
 */
const BUBBLE_PROSE = [
  "[--tw-prose-body:currentColor]",
  "[--tw-prose-headings:currentColor]",
  "[--tw-prose-lead:currentColor]",
  "[--tw-prose-links:currentColor]",
  "[--tw-prose-bold:currentColor]",
  "[--tw-prose-counters:currentColor]",
  "[--tw-prose-bullets:currentColor]",
  "[--tw-prose-hr:currentColor]",
  "[--tw-prose-quotes:currentColor]",
  "[--tw-prose-quote-borders:currentColor]",
  "[--tw-prose-captions:currentColor]",
  "[--tw-prose-th-borders:currentColor]",
  "[--tw-prose-td-borders:currentColor]",
].join(" ");

function isEmptyValue(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function prettyJson(value: unknown): string | undefined {
  if (isEmptyValue(value)) return undefined;
  const json = JSON.stringify(value, null, 2);
  return typeof json === "string" ? json : undefined;
}

/**
 * `argsText` rather than `args`: the converter writes the raw input verbatim, while `args` is a
 * *partial* parse the library derives from it and coerces to `{}` for a non-object input (a bare
 * string, an array), which would silently blank the call's payload.
 */
function parseArgs(argsText: string): unknown {
  if (argsText.length === 0) return undefined;
  try {
    return JSON.parse(argsText) as unknown;
  } catch {
    return argsText;
  }
}

/**
 * A collapsible payload. `list-none` so the row reads as a line, not as an OS disclosure widget.
 *
 * Omitting `open` leaves the `<details>` **uncontrolled**, and that is load-bearing rather than a
 * convenience: React only rewrites the attribute when the prop it rendered last changes, so a block
 * whose `open` is computed from content that grows (a run of thinking, a streaming result) would
 * snap shut under a reader who had opened it, at whatever token crossed the threshold. With no prop
 * there is nothing to re-apply.
 */
function Disclosure({ summary, body, open }: { summary: ReactNode; body: string; open?: boolean }) {
  return (
    <details open={open} className="min-w-0">
      <summary className="cursor-pointer break-words">{summary}</summary>
      <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-muted p-2 text-left font-mono text-xs leading-relaxed text-foreground">
        {body}
      </pre>
    </details>
  );
}

/**
 * The agent's own words, rendered as markdown.
 *
 * This is the surface the feature exists for. Agent replies arrive full of code spans, fenced
 * blocks, lists and headings, and rendering them literally put backticks and hashes on screen -
 * the transcript showed `` `forward.ts` `` rather than a filename.
 *
 * **No bubble, which is requirement 3 and a change of what a fill means here.** The agent's `accent`
 * wash was the largest box in the transcript and the least informative: an agent reply is most of
 * what a conversation *is*, so filling it drew a border round "the content" and left the human's
 * turns — the short things you scan for — competing with it. With this gone the only filled thing in
 * the transcript is a human turn, which is a distinction worth spending a fill on.
 *
 * The old wash also had to be translucent to survive both surfaces this renders onto (`--card` in
 * the buddy layout, `--background` in the workbench). Nothing to composite now: the text simply sits
 * on whichever surface it is given, which is correct on both by construction.
 *
 * `whitespace-pre-wrap` is dropped along with `BUBBLE`, and that is not a loss: `MarkdownContent`
 * resets it on its own root anyway (see that file), because the newline text nodes between block
 * elements would otherwise paint as blank lines. The box was setting a property its only child
 * un-set.
 */
export const TranscriptText: TextMessagePartComponent = ({ text }) => (
  <div data-turn="assistant" className={cn(MEASURE, "min-w-0 break-words px-1 text-sm leading-relaxed text-foreground")}>
    {/* No `BUBBLE_PROSE` here, and that is not an omission: the agent's text sits on the pane in the
        page's own foreground, which is exactly the colour prose would pick for itself. The override
        belongs to the one box that departs from it — a filled human bubble. */}
    <MarkdownContent text={text} />
  </div>
);

type MessageLike = { role?: string; metadata?: { custom?: Record<string, unknown> } };

function authorOf(message: unknown): CadreAuthor | undefined {
  const author = (message as MessageLike | undefined)?.metadata?.custom?.["author"];
  return typeof author === "object" && author !== null ? (author as CadreAuthor) : undefined;
}

/**
 * The selectors below are module-level constants on purpose: `useAuiState` memoizes on selector
 * identity, and each returns a primitive so the `Object.is` comparison it does actually settles.
 */
type TurnState = { message: { index: number }; thread: { messages: readonly unknown[] } };

const selectAuthorId = (state: TurnState): string => authorOf(state.message)?.userId ?? "";
const selectAuthorName = (state: TurnState): string => authorOf(state.message)?.name ?? "";

/**
 * Everything the transcript can tell two speakers apart by, as one comparable string.
 *
 * Id *and* name, because `convert.ts` coerces a missing field to `""` and either half can be
 * absent: an id-less turn is still distinguishable by name, and a rename mid-session should show
 * the new name rather than hide under the old one's heading. Two turns whose id and name are both
 * empty are genuinely indistinguishable - they compare equal, which is why they are also drawn
 * with no name at all rather than under a shared invented one.
 *
 * A NUL joins the two halves rather than a space, because a display name may contain spaces and a
 * separator that can occur inside either half lets `{id:"a", name:"b c"}` and `{id:"a b",
 * name:"c"}` compare equal.
 */
const selectTurnKey = (state: TurnState): string => `${selectAuthorId(state)}\u0000${selectAuthorName(state)}`;

function turnKeyOf(message: MessageLike | undefined): string {
  const author = authorOf(message);
  return `${author?.userId ?? ""}\u0000${author?.name ?? ""}`;
}

/**
 * Is the turn before this one the same person's?
 *
 * Consecutive turns from one speaker should read as one block, so the second and later ones drop
 * the name and tighten up. Grouping is decided here rather than in `convert.ts` because the
 * library re-chunks messages after conversion - a converter-side flag would be computed against a
 * list that no longer exists by the time it is rendered.
 *
 * At index 0 the lookup is `messages[-1]`, i.e. `undefined`, and the `role` guard rejects it - the
 * first turn in a transcript is never a continuation.
 */
const selectGroupedWithPrevious = (state: TurnState): boolean => {
  const previous = state.thread.messages[state.message.index - 1] as MessageLike | undefined;
  if (previous?.role !== "user") return false;
  return turnKeyOf(previous) === selectTurnKey(state);
};

export interface UserTurn {
  /** Display name, falling back to the author id; empty when the turn carries no attribution. */
  name: string;
  /**
   * The author's id, empty when the turn carries none.
   *
   * Exposed so a visible speaker heading can open that person's card. Separate from `name` because a
   * turn can carry one without the other -- a mirrored transcript has a name and no id -- and a card
   * keyed on a display name would be a card about whoever happens to share it.
   */
  userId: string;
  /** The reader's own turn - drawn filled, on the right. */
  mine: boolean;
  /** Continuation of the previous turn by the same person. */
  grouped: boolean;
}

/**
 * Multi-human attribution has no first-class assistant-ui concept, so the converter parks the
 * author in `metadata.custom` and this reads it back.
 *
 * Two rules, because there are two kinds of turn. An **attributed** one is decided by the id, and
 * an unknown reader claims nothing. An **unattributed** one - a mirrored transcript, where the
 * vendor file records no identity for whoever typed - has no id to compare, so ownership comes
 * from the session instead: see `ViewerIdentity.ownsUnattributed`.
 *
 * # The session can also supply the *author* of an unattributed turn
 *
 * It used to supply only the boolean, and a turn that was not the reader's stayed nameless -- which
 * the label then rendered as "Another person", a claim about a stranger from a flag whose false
 * branch only ever meant "not established as yours". A mirrored session's turns were typed at the
 * host's keyboard and nobody but its owner has one, so `ViewerIdentity.unattributedAuthor` names
 * them and this substitutes it. The substitution is **only** for a turn that carries no author of
 * its own: a stamped identity always wins, because the machine's owner is an inference about the
 * host and a stamped author is a fact about the message.
 */
export function useUserTurn(): UserTurn {
  const authorId = useAuiState(selectAuthorId);
  const authorName = useAuiState(selectAuthorName);
  const grouped = useAuiState(selectGroupedWithPrevious);
  const { userId: viewerUserId, ownsUnattributed = false, unattributedAuthor } = useViewer();
  // Name as well as id: a turn carrying only a display name is still attributed to *somebody*, so
  // it must not fall through to the session-level rule and be claimed by the reader.
  const attributed = authorId.length > 0 || authorName.length > 0;
  /*
    **The name is what licenses the substitution, not the id.** An owner id with no display name
    behind it (the relay could not read the user row) is not something this can head a turn with,
    and passing the id alone was actively worse than passing nothing: the label falls back to the
    role noun, `SpeakerName` still sees an id, and the reader gets a profile card announced as
    "about Human". So the two travel together or not at all.

    An id is still optional in the other direction -- a name the relay resolved for an owner row it
    has since lost heads the turn as plain text, exactly as an `@mention` minted on a foreign relay
    does. Print what is known; open no card about an id nothing can resolve.
  */
  if (!attributed && unattributedAuthor?.name !== undefined && unattributedAuthor.name.length > 0) {
    return {
      name: unattributedAuthor.name,
      // Present, so the heading becomes a `UserCard` trigger: this is what turns a mirrored
      // session's speaker from dead text into something a reader can click.
      userId: unattributedAuthor.userId ?? "",
      // Still the session's answer. The author being *known* says nothing about whose it is: the
      // provider withholds the name for the reader's own machine precisely so that `You` survives.
      mine: ownsUnattributed,
      grouped,
    };
  }
  return {
    // No placeholder: a turn with no attribution at all says nothing, which is the truth. An
    // invented "Unknown" heading over every turn of a mirrored session would be noise, and worse,
    // would look like a participant.
    name: authorName || authorId,
    userId: authorId,
    // An unknown viewer means "not mine" - see `viewer.tsx` for why that is the safe direction.
    mine: attributed
      ? viewerUserId !== undefined && authorId.length > 0 && authorId === viewerUserId
      : ownsUnattributed,
    grouped,
  };
}

/** `user_message` text. Whose it is decides which side and which fill; `UserMessage` aligns it. */
/**
 * The payload a turn was sent with, when it differs from what the person typed.
 *
 * Module-level and primitive-returning for the reason documented above `selectAuthorId`:
 * `useAuiState` memoizes on selector identity and settles with `Object.is`, so returning the
 * object itself would re-render on every tick.
 */
function sentOf(message: unknown): CadreSentPayload | undefined {
  const sent = (message as MessageLike | undefined)?.metadata?.custom?.["sent"];
  return typeof sent === "object" && sent !== null ? (sent as CadreSentPayload) : undefined;
}

/**
 * The mentions on this turn, as a **string**, for the reason stated above `selectAuthorId`:
 * `useAuiState` memoizes on selector identity and settles with `Object.is`, so a selector returning
 * the array itself would report a change on every tick and re-render the whole bubble. Serialising
 * gives it a primitive to compare, and the caller parses once in a memo.
 */
const selectMentionsJson = (state: TurnState): string => {
  const mentions = (state.message as MessageLike | undefined)?.metadata?.custom?.["mentions"];
  return Array.isArray(mentions) && mentions.length > 0 ? JSON.stringify(mentions) : "";
};

const selectSentFullText = (state: TurnState): string => sentOf(state.message)?.fullText ?? "";
const selectSentInjectedChars = (state: TurnState): number =>
  (sentOf(state.message)?.injected ?? []).reduce((n, span) => n + span.chars, 0);

/**
 * Where a typed prompt stops being a chat bubble and starts being a wall.
 *
 * Measured, not guessed. Over a real 46-turn transcript the largest human turns *after* injected
 * material is stripped are 499, 427, 358, 338 and 290 characters - every one of them genuinely
 * typed, so none carries the payload disclosure below, and every one of them buries the agent's
 * reply the reader is actually scrolling for. 290 is already too long, so the cutoff has to sit
 * under it; 240 is also about three lines at the bubble's own 75-character `MEASURE`, which makes
 * the collapsed form read as a preview rather than as a truncation artefact.
 *
 * Only human turns are clamped. Agent output is the thing people are here to read, and hiding it
 * behind a control would be a different bug with the same shape.
 */
const PROMPT_PREVIEW_LIMIT = 240;

/**
 * The first ~`PROMPT_PREVIEW_LIMIT` characters, cut at a word boundary when one is near enough.
 *
 * Two things it must not do. It must not collapse to a two-word preview when the budget holds no
 * whitespace at all (a pasted URL, a stack frame), so a boundary is only honoured in the last
 * third. And it must not cut an astral character in half: `String.prototype.slice` counts UTF-16
 * code units, so a boundary landing between a surrogate pair leaves a lone half that renders as a
 * replacement glyph - which is the one way a preview can show something the person did not type.
 */
function previewOf(text: string): string {
  const highSurrogate = text.charCodeAt(PROMPT_PREVIEW_LIMIT - 1);
  const end = highSurrogate >= 0xd800 && highSurrogate <= 0xdbff ? PROMPT_PREVIEW_LIMIT - 1 : PROMPT_PREVIEW_LIMIT;
  const slice = text.slice(0, end);
  const boundary = slice.search(/\s+\S*$/);
  const cut = boundary > PROMPT_PREVIEW_LIMIT * (2 / 3) ? boundary : end;
  return `${text.slice(0, cut).trimEnd()}…`;
}

/**
 * A human turn's text: a bubble, clamped to a preview when it is long, over the two disclosures
 * that must never be confused with each other.
 *
 * **"What I typed" and "what the model received" are different questions**, so they keep different
 * controls. The *first* is this component's own show-more: the whole prompt is right there in the
 * bubble, just folded. The *second* is the `fullText` disclosure below, which appears only when
 * the payload genuinely differs from the typed text - a slash command expanded, an AGENTS.md
 * prepended - and which is the only thing that can answer "what was the agent actually sent".
 * Collapsing the two into one control would re-create the bug where injected machine output reads
 * as something a person said.
 *
 * Both sit *inside* the message's column, so a clamped bubble keeps the alignment and the measure
 * of an unclamped one: `UserMessage` aligns the column (`items-end` for the reader's own turns)
 * and every element here is bounded by `MEASURE`, the toggle included. Bounded, not fixed - a
 * bubble is still as wide as its content, and expanding a preview whose lines all happen to be
 * short can widen it. Nothing *moves*, which is the property that matters; the alternative (a
 * hard width on a chat bubble) would make every short turn a full-width slab.
 */
export const TranscriptUserText: TextMessagePartComponent = ({ text }) => {
  const { mine } = useUserTurn();
  const fullText = useAuiState(selectSentFullText);
  const injectedChars = useAuiState(selectSentInjectedChars);
  const mentionsJson = useAuiState(selectMentionsJson);
  const [expanded, setExpanded] = useState(false);
  const clampable = text.length > PROMPT_PREVIEW_LIMIT;
  /*
    Non-empty means this turn was addressed to a colleague and **withheld from the agent**. Parsed
    from the serialised selector above; the `catch` is not defensive dressing, it is what keeps a
    payload from a newer daemon from blanking a bubble that would otherwise render fine as prose.
  */
  const mentions = useMemo<MentionRef[]>(() => {
    if (mentionsJson === "") return [];
    try {
      return JSON.parse(mentionsJson) as MentionRef[];
    } catch {
      return [];
    }
  }, [mentionsJson]);
  const held = mentions.length > 0;
  return (
    <>
    <div
      data-turn="user"
      /*
        **Both corners cut on the right now**, because both bubbles are on the right: `UserMessage`
        aligns every human turn to `items-end` whoever typed it, so a `rounded-tl-sm` on somebody
        else's turn would notch the corner it is *not* anchored to. The fills still differ, and with
        the side no longer distinguishing people they and the name above are what does.
      */
      className={cn(
        BUBBLE,
        "rounded-tr-sm",
        mine ? "bg-primary text-primary-foreground" : "bg-primary/25 text-foreground",
      )}
    >
      {/*
        **The preview is plain text; the whole prompt is markdown.** Not an oversight - a preview
        is a cut at a character count, and markdown is not a character-local grammar. Cutting at
        240 characters lands inside an unterminated fence or table roughly as often as a long
        prompt contains one, and an unterminated fence swallows everything after it: the preview
        would render as a code block containing the rest of the message, which is a worse lie than
        showing three backticks. Sanitizing the cut (closing whatever it opened) is the other
        option and is strictly guesswork about text the reader has not asked to see yet.

        The trade is that expanding changes how the same text is drawn. That is visible, one click
        away, and honest; a silently mis-parsed preview is none of those.
      */}
      {/* A held turn is drawn as **linked plain text, never markdown**. Two reasons, and the second
          is the load-bearing one: the whole content of such a message is typically one sentence
          addressed to a person, so markdown buys nothing; and a mention has to be an interactive
          element at a known offset, which a markdown renderer is free to re-wrap, re-order or drop.
          Handing those offsets to a renderer that may not honour them is how a link ends up over
          the wrong words. */}
      {held ? (
        <MentionedText text={text} mentions={mentions} />
      ) : clampable && !expanded ? (
        previewOf(text)
      ) : (
        // See `BUBBLE_PROSE`: prose sets its own colour, and inside a filled bubble that is the
        // wrong one.
        <MarkdownContent text={text} className={BUBBLE_PROSE} />
      )}
    </div>
      {/* The fact that matters is not "this mentions somebody" - the `@` says so - but "the model
          has not been told this", which is invisible and changes how the rest of the conversation
          should be read. */}
      {held ? <HeldNotice /> : null}
      {clampable ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          className={cn(
            MEASURE,
            "truncate px-1 text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground",
          )}
        >
          {/* Counted in code points, not UTF-16 units: an emoji is one character to the person
              who typed it, and `String.length` would report two. */}
          {expanded ? "Show less" : `Show the whole prompt (${[...text].length.toLocaleString()} characters)`}
        </button>
      ) : null}
      {fullText.length > 0 ? (
        <div className={cn(MEASURE, "min-w-0 text-xs text-muted-foreground")}>
          <Disclosure
            open={false}
            summary={
              injectedChars > 0
                ? `full input sent to the model (+${injectedChars.toLocaleString()} injected chars)`
                : "full input sent to the model"
            }
            body={fullText}
          />
        </div>
      ) : null}
    </>
  );
};

/**
 * `tool_call`, with its result folded in by the converter.
 *
 * Folding is relocation: `[call, text, result]` renders as `[call-with-result, text]`. That is the
 * price of assistant-ui's chunking (a `{role:"tool"}` message crossing a user turn is *discarded*
 * by `joinExternalMessages`), and it is why the result is drawn as its own sibling row rather than
 * nested inside the call's `<details>` - the two lines still read as two lines.
 *
 * The block is indented under the agent's bubble and recessed onto the page background rather than
 * filled like one: it belongs to the agent's turn without pretending to be part of what the agent
 * said.
 */
export function TranscriptToolCall({
  toolName,
  argsText,
  result,
  isError,
  providerMetadata,
}: ToolCallMessagePartProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // `aria-expanded` on a button that controls nothing nameable is half a statement — see
  // `ThinkingPart`, which needs this for the same reason and gets the id the same way.
  const bodyId = useId();
  // A kilobyte of output unfolding below this row used to push it off the top of the pane; the
  // header holds still instead, so the output's first line lands where the header was. See
  // {@link useAnchoredToggle}.
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  // A synthesized call carrying an orphaned result: there was no `tool_call` event, so drawing a
  // header for it would invent one.
  const orphan =
    providerMetadata?.["cadre"]?.["orphanResult"] === true && toolName === UNKNOWN_TOOL_NAME;

  const running = result === undefined;
  const failed = isError === true;
  const output = resultText(result);
  const args = parseArgs(argsText);
  const input = prettyJson(args);
  // Expanding reveals the call's whole input as well as its output. The header names only the
  // argument that identifies the call (`Bash(cargo test)`), which is the right line to read at a
  // glance and the wrong one to audit an `Edit` from — so the payload is a click away rather than
  // gone. This is what the old `<details>` block showed on every call, unasked.
  const hasBody = output.length > 0 || input !== undefined;

  /*
    **One line closed, everything open — requirement 7.**

    This used to show a three-line preview of the output on every call, with a `… +N lines` control
    for the rest. The preview was the right idea at the wrong scale: it is three rows of machinery per
    call, and a round that greps and edits its way through a refactor makes twenty calls. Sixty rows
    of output between two sentences is what buried the conversation, and it is the same defect the
    grouping in `ToolRun.tsx` attacks from the other side.

    So a closed call is exactly its header, and the disclosure marker beside it is what says there is
    more. `outputLines` is what `previewLines` became once nothing wanted a preview.

    `orphan` opts out: it has no header to click, so it is drawn open. See the body below.
  */
  const lines = open || orphan ? outputLines(output) : [];
  const headline = toolHeadline(toolName, args);
  const status = running
    ? t("session.transcript.toolRunning")
    : failed
      ? t("session.transcript.toolFailed")
      : t("session.transcript.toolOk");

  const header = (
    <>
      {/* The dot is the status, as Claude Code draws it. It is `aria-hidden` and followed by the
          same word in text, because colour on its own is exactly the cue a reader who cannot see
          it does not get — which is why the row it replaced said `[ok]` in words. */}
      <span
        aria-hidden
        className={cn(
          "mt-[0.4em] h-1.5 w-1.5 shrink-0 rounded-full",
          running
            ? "animate-pulse bg-muted-foreground motion-reduce:animate-none"
            : failed
              ? "bg-destructive"
              : "bg-ok",
        )}
      />
      <span className="sr-only">{status}</span>
      {/* The header is one line by nature — a name and the argument that identifies the call — so it
          is cut rather than wrapped while the block is closed. A long path is the ordinary case, and
          wrapping it pushed the result two rows down for no gain. Opened, it wraps with everything
          else, because then the reader wants the whole path. */}
      <span className={cn("min-w-0 flex-1 text-foreground", open ? "break-words" : "truncate")}>
        {toolName}
        {headline === undefined ? null : (
          <span className="text-muted-foreground">{`(${headline})`}</span>
        )}
      </span>
      {/*
        The marker is what carries "there is more here" now that a closed call shows no output at
        all. Without it a call with a kilobyte of result and one with none look identical, and the
        only way to find out is to click every row.

        `aria-hidden`, because the button already announces `aria-expanded` — a glyph in the
        accessibility tree would say the same thing a second time, in worse words.
      */}
      {hasBody ? (
        <span aria-hidden className="shrink-0 opacity-60">
          {open ? "▾" : "▸"}
        </span>
      ) : null}
    </>
  );

  return (
    <div
      // The handle both the unit tests and the e2e specs find a tool block by. It replaces the
      // `<details>` element they used to locate — that was never a deliberate contract, just the
      // only stable thing in the markup, so removing the disclosure would otherwise have left them
      // matching on the tool's *name* in free text and picking up the prose around it.
      //
      // Absent on an orphan, which is a result with no call: stamping it `unknown` would put a
      // handle for "a tool call happened here" on the one case where the whole point is that none
      // is known to have.
      data-tool-call={orphan ? undefined : toolName}
      className={cn(
        // Indented, so the measure has the indent taken out of it - see `INDENTED_MEASURE`.
        INDENTED_MEASURE,
        // **Wrapping is decided per line, not here.** This used to carry
        // `whitespace-pre-wrap break-words`, which every row inherited — so a clamped row could not
        // be clamped: the `whitespace-pre` it sets lost to the inherited `pre-wrap` on the ancestor.
        // `ToolLine` owns the choice now, because the choice differs by state: one row per line
        // when collapsed, everything when open.
        //
        // **No fill, and that is the change.** This was a `bg-accent` card with the payload in a
        // second `bg-muted` block inside it, so a transcript that is mostly tool calls read as a
        // column of nested boxes with the conversation lost between them. Claude Code spends no
        // chrome at all here: a dot, a name, and the output indented under a corner. The indent and
        // the monospace are what say "machinery, not speech" — the border never was.
        "ml-2 overflow-hidden font-mono text-xs leading-relaxed",
      )}
    >
      {orphan ? null : hasBody ? (
        <button
          type="button"
          aria-expanded={open}
          /*
            **Only while the body exists**, for the reason `ToolRun` records: the body is now
            unmounted when closed, and `aria-controls` naming an absent id is a dangling reference.
            `aria-expanded` alone is complete for a closed disclosure. This was correct until the
            change that stopped rendering the body, which is exactly the kind of regression a diff
            hides — the attribute did not move, its referent did.
          */
          {...(open ? { "aria-controls": bodyId } : {})}
          ref={anchor.ref}
          className="flex w-full items-start gap-1.5 text-left hover:opacity-80"
          onClick={() => anchor.hold(() => setOpen((was) => !was))}
        >
          {header}
        </button>
      ) : (
        // Nothing to open — a call still running, or one whose result was empty. A button that
        // toggles nothing announces an affordance that is not there.
        <div className="flex w-full items-start gap-1.5">{header}</div>
      )}
      {/*
        Unmounted rather than emptied when closed, which is what makes the one-line rule pay for
        itself: a closed call costs one row of DOM instead of a `<div>` holding nothing. It is also
        why the `… +N lines` control is gone — there is no partial view left for it to complete.
      */}
      {/*
        **An orphan is always open, and that is not an exception for its own sake.** It has no header
        — there was no `tool_call` event, so drawing one would invent it — which means there is nothing
        to click. Gating its body on `open` would render a result with no way to reach it: literally an
        empty row where some stranded output used to be.
      */}
      {hasBody && (open || orphan) ? (
        <div id={bodyId} className={cn("mt-0.5", failed ? "text-destructive" : "text-muted-foreground")}>
          {input !== undefined ? <ToolLine corner>{input}</ToolLine> : null}
          {lines.map((line, index) => (
            <ToolLine
              // Index: these are lines of one immutable string, so position *is* identity and
              // nothing is reordered or inserted between them.
              key={index}
              corner={index === 0 && input === undefined}
            >
              {line}
            </ToolLine>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One line of a tool's output, indented under the header with Claude Code's corner on the first.
 *
 * The marker sits in its own fixed cell rather than being prepended to the text, so a line that
 * wraps aligns under itself instead of under the corner — which is the whole reason the corner is
 * legible as a bracket rather than as a character that happens to be there.
 *
 * `└` (U+2514) rather than Claude Code's `⎿` (U+23BF). The terminal it draws in has a font chosen
 * to cover box-drawing oddities; a browser has whatever the reader's system supplies, and U+23BF is
 * absent from common UI stacks — it rendered here as a fallback glyph sitting on the baseline
 * instead of a corner. U+2514 is in every monospace face and says the same thing.
 */
const CORNER = "└";

function ToolLine({
  corner = false,
  clamp = false,
  children,
}: {
  corner?: boolean;
  /**
   * One line of the transcript is one line on screen: overflow is cut with an ellipsis rather than
   * wrapped.
   *
   * **Collapsed only.** A preview is a shape — three lines, however long each one is — and wrapping
   * broke it: a single long result line filled six rows, so the "three lines" the `… +N lines` count
   * promises became most of the pane. Expanded, the opposite rule applies and nothing is cut,
   * because the reader has asked to see the whole thing and an ellipsis would hide the part they
   * opened it for.
   *
   * `whitespace-pre` rather than Tailwind's `truncate`, whose `whitespace-nowrap` **still collapses
   * runs of spaces** — that flattened the indentation of every pretty-printed payload, and a JSON
   * block came out flush left. `pre` keeps the spaces and still refuses to wrap. `min-w-0` is what
   * lets either take effect inside a flex row: without it the span's min-content width wins and it
   * overflows instead of ellipsing.
   */
  clamp?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-1.5 pl-1">
      <span aria-hidden className="w-3 shrink-0 select-none opacity-60">
        {corner ? CORNER : ""}
      </span>
      <span
        className={cn(
          "min-w-0",
          clamp ? "overflow-hidden text-ellipsis whitespace-pre" : "whitespace-pre-wrap break-words",
        )}
      >
        {children}
      </span>
    </div>
  );
}

/**
 * A quiet aside between turns: small, muted, and in a centred column, so it is legible but never
 * mistaken for something a participant said.
 *
 * `justify` is the *text* alignment inside that column, and it is not cosmetic. A bare marker
 * ("[status] session started") reads as an aside when it is centred; a status carrying a model's
 * thinking, or a raw tail line, is several lines of prose, and centre-justified prose is markedly
 * harder to read than the flat log it replaced. So content sets `justify="left"` and markers keep
 * the default.
 */
function Meta({
  className,
  mono = false,
  justify = "center",
  marker,
  children,
}: {
  className?: string;
  mono?: boolean;
  justify?: "center" | "left";
  /**
   * A `data-*` attribute name to hang on the row, for the one aside whose text cannot be predicted.
   *
   * Every other `Meta` caller is findable by its words. A time separator's words are a clock time in
   * the reader's own locale and timezone, so a test that located it by text would have to rebuild
   * the very formatting it is checking — and would then pass whatever that formatting said.
   */
  marker?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex w-full justify-center">
      <div
        {...(marker === undefined ? {} : { [marker]: "" })}
        className={cn(
          "min-w-0 max-w-[min(75ch,92%)] whitespace-pre-wrap break-words text-xs leading-relaxed",
          justify === "left" ? "w-full text-left" : "text-center",
          mono ? "font-mono" : undefined,
          className ?? "text-muted-foreground",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** `assistant_text`, but from the tail adapter's raw line channel - machinery, so monospace. */
const TranscriptLinePart: DataMessagePartComponent<CadreTranscriptLineData> = ({ data }) => (
  <Meta mono justify="left">
    {data.text}
  </Meta>
);

/**
 * **Why this chat view has no conversation in it** - rendered where the conversation would be.
 *
 * `pty` mode has two channels (§3.1): the terminal's bytes, and the vendor's own transcript, which
 * is the *only* source of structured events. When the second one is missing or dead, chat is empty
 * for the life of the session while the terminal beside it looks perfectly healthy - which reads as
 * a broken app, and is the single hardest thing about this mode to diagnose from the outside.
 *
 * The daemon has always said so (`status { structured: false, reason }`, emitted for exactly this).
 * What was missing was anywhere for it to land: the converter kept `phase` and dropped the rest, so
 * the user got `[status] running` and no explanation. This is that place.
 *
 * Deliberately a **transcript entry** and not a banner. It happened at a moment - the binding
 * started without a structure channel, or ten seconds after a message was typed nothing had been
 * written - and the recovery notice that may follow it only makes sense in sequence. A pinned banner
 * would also have to be dismissed, and it would still be there after the thing it describes healed.
 *
 * Left-aligned prose rather than a centred `[status] …` line, and coloured: this is the one status
 * a reader has to actually read, and it is the difference between "no data yet" and "no data ever".
 */
function StructureNotice({ structured, reason }: { structured: boolean; reason?: string }) {
  const headline = structured
    ? "Chat is receiving this session's transcript again."
    : "This session's chat has no transcript to show.";
  // The reason is the daemon's own sentence and is not written to be concatenated - it ends without
  // punctuation, and running the hint straight onto it produced "…terminal bytes only The terminal
  // view still…". Terminated here rather than there: the wording belongs to whoever emitted it.
  const detail = reason === undefined ? undefined : /[.!?]$/.test(reason) ? reason : `${reason}.`;
  return (
    <Meta justify="left" className={structured ? "text-ok" : "text-warn"}>
      <span className="font-medium">{headline}</span>
      {detail === undefined ? null : <span className="text-muted-foreground">{` ${detail}`}</span>}
      {structured ? null : (
        <span className="text-muted-foreground">
          {" The terminal view still shows everything the agent does."}
        </span>
      )}
    </Meta>
  );
}

/**
 * A status line, and its detail when it carries one.
 *
 * The detail is where the mirror normalizers put content that has no better home: a model's
 * thinking text, a compaction summary, the stdout of a local command. Rendering only `phase`
 * dropped all of it on the floor - present on the wire, invisible on screen - which reads as the
 * transcript having lost the reasoning rather than the renderer having ignored it.
 *
 * Long detail folds into the same disclosure the tool parts use, so a thinking block does not
 * bury the conversation it belongs to.
 */
const StatusPart: DataMessagePartComponent<CadreStatusData> = ({ data }) => {
  const summary = `[status] ${data.phase}`;
  if (data.structured !== undefined) return <StructureNotice structured={data.structured} reason={data.reason} />;
  if (data.detail === undefined || data.detail === null) return <Meta>{summary}</Meta>;
  const text = typeof data.detail === "string" ? data.detail : prettyJson(data.detail);
  if (!text) return <Meta>{summary}</Meta>;
  if (typeof data.detail === "string" && text.length <= DETAIL_THRESHOLD) {
    // Short enough to sit inline, but it is still prose - left, not centred.
    return <Meta justify="left">{`${summary} ${text}`}</Meta>;
  }
  return (
    <Meta justify="left">
      <Disclosure summary={summary} body={text} open={text.length <= DETAIL_THRESHOLD} />
    </Meta>
  );
};

/**
 * How much reasoning this is, said beside the header rather than instead of it.
 *
 * The step count and the elapsed seconds and nothing else. This used to lead with the words
 * "Thinking process" and deliberately show no preview of the text; the text is now on screen under
 * it, so the header is a translated word (`session.transcript.thinking`) and this is only the scale
 * of what is under it. Seconds are omitted below one rather than rendered as `0s`, since a run that
 * arrived in one batch has no duration to report - and a span that comes out negative, which an
 * out-of-order insert can produce, is dropped for the same reason rather than printed.
 */
function thinkingMeta({ segments, startedAt, endedAt }: CadreThinkingData): string | undefined {
  const bits: string[] = [];
  if (segments.length > 1) bits.push(`${segments.length} steps`);
  const seconds = Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);
  if (Number.isFinite(seconds) && seconds >= 1) bits.push(`${seconds}s`);
  return bits.length === 0 ? undefined : bits.join(" · ");
}

/**
 * A run of a model's thinking, as three lines of quiet grey text.
 *
 * The converter gathers contiguous `status { phase: "thinking" }` events and `agent_thought_chunk`
 * fragments into a single message (see `CadreThinkingData`) because assistant-ui renders per
 * message; this draws that run the way Claude Code does - a `✻ Thinking` header, and the reasoning
 * itself underneath in muted text.
 *
 * **The bound is three lines now, not an arrow.** This was a `<details>` showing a step count and no
 * preview at all, on the argument that a slice of the wall is still wall. That argument was wrong
 * about which wall: a dozen `[status] thinking …` rows is the thing worth preventing, and
 * `line-clamp-3` prevents it just as completely while letting the reader see what the model was
 * actually working on. The cost is stated rather than hidden: a long run now occupies three lines
 * where it occupied one, and reaching the rest is a click either way.
 *
 * **In the agent's column, not the centred one.** Every other quiet row goes through `Meta`, which
 * centres a narrow column between the turns - and that is right for `[status] session started`,
 * which is an aside *about* the session. Reasoning is not an aside: it is the agent's own turn, one
 * beat before the answer, and Claude Code puts it flush left where the answer will appear. Centred,
 * it read as a caption floating in the middle of an otherwise left-aligned transcript. So this
 * borrows the tool block's geometry instead - `ml-2` under the bubble, `INDENTED_MEASURE` so it
 * cannot outdent the speech it belongs to - and skips the fill, because thought is not machinery.
 *
 * Collapsed by default, and `useState` rather than an `open` computed from the content, for the
 * reason `Disclosure` documents: a run that is still growing would otherwise snap shut under a
 * reader who had opened it, at whatever token crossed the threshold.
 */
const ThinkingPart: DataMessagePartComponent<CadreThinkingData> = ({ data }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const meta = thinkingMeta(data);
  // `aria-expanded` on a button that controls nothing nameable is half a statement: the clamp is
  // visual only, so the body is in the tree either way and a reader hearing "collapsed" needs to be
  // able to find what that refers to. `useId` rather than the message id, which this part is not given.
  const bodyId = useId();
  return (
    <div
      className={cn(
        INDENTED_MEASURE,
        // The declarations `Meta` used to supply, now that this no longer goes through it.
        "ml-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        className="flex w-full items-center gap-1.5 text-left hover:opacity-80"
        onClick={() => setOpen((was) => !was)}
      >
        <span aria-hidden>{"✻"}</span>
        <span className="font-medium">{t("session.transcript.thinking")}</span>
        {meta === undefined ? null : <span className="opacity-70">{meta}</span>}
      </button>
      {/* `line-clamp-3` is what bounds it, and it has to come off when the reader expands, or the
          clamp keeps winning over the taller content. */}
      <div id={bodyId} className={cn("mt-0.5", open ? undefined : "line-clamp-3")}>{data.segments.join("\n\n")}</div>
    </div>
  );
};

const ErrorPart: DataMessagePartComponent<CadreErrorData> = ({ data }) => (
  <Meta className="font-medium text-destructive">{`[error] ${data.message}`}</Meta>
);

/**
 * Informational only. The decision is made in the pinned `PermissionPrompt` bar at the bottom of
 * `SessionPanel` (spec §8.2); an inline approval control here would be a second channel to the
 * same decision, with different role rules.
 */
const PermissionRequestPart: DataMessagePartComponent<CadrePermissionRequestData> = ({ data }) => (
  <Meta className="text-warn">{`[permission] ${data.tool}`}</Meta>
);

const ApprovalResolvedPart: DataMessagePartComponent<CadreApprovalResolvedData> = ({ data }) => (
  <Meta className="text-ok">
    {`${data.name || data.userId || "?"} ${data.decision === "allow" ? "approved" : "denied"}: ${data.requestId}`}
  </Meta>
);

/**
 * A question that stopped being one without anybody answering it.
 *
 * Muted rather than `text-ok`, and worded as a fact about the *request* rather than about a person:
 * `ApprovalResolvedPart` above names whoever decided, and this one must never look like it does.
 */
const PermissionWithdrawnPart: DataMessagePartComponent<CadrePermissionWithdrawnData> = ({ data }) => (
  <Meta className="text-muted-foreground">{`[withdrawn] ${data.requestId}: ${data.reason}`}</Meta>
);

/**
 * The agent's plan: one checklist, replaced in place by the converter rather than re-appended.
 *
 * A monospace list rather than the `Disclosure`-over-JSON that `binding_changed` and a long status
 * detail get, because a plan is the one `data-*` payload a reader *scans*: the marks have to align
 * down the left edge, and `{"entries":[{"content":…` does not. Left-justified for the reason in
 * `Meta`'s header - several lines of prose, centred, are harder to read than the log they replaced.
 *
 * `1/3` rather than a phase word: the question a plan row answers at a glance is how far along the
 * agent is, and the entries underneath say the rest.
 *
 * Two degradations that are deliberate rather than defensive. `PlanEntryStatus` is an **open enum**
 * on the wire, so a status this build has never heard of gets `[?]` instead of being coerced into
 * one of the three we know - "this build cannot tell you the state of this task" is honest, and
 * drawing it as pending would not be. And only `high` priority is surfaced: `medium` and `low`
 * would put a word on every line to say nothing, while a high-priority task is the one thing in a
 * plan a reader needs pulled out of it.
 */
const PlanPart: DataMessagePartComponent<CadrePlanData> = (props) => {
  // Annotated on the way in, because the library's generic is inert: `DataMessagePartProps<T>` is
  // `MessagePartState & DataMessagePart<T>`, and `MessagePartState` is a union that already
  // contains `DataMessagePart` at its default `any` - so `props.data` widens back to `any` no
  // matter what `T` says. Every other part in this file gets the same `any` and only notices it
  // when, like this one, it reads through an array callback.
  const { entries }: CadrePlanData = props.data;
  // `planProgress` and `PLAN_MARK` come from `agentBoard.ts` because the pinned board draws the same
  // checklist from the same events; two copies of "how far along is it" is two answers waiting to
  // disagree.
  const { done, total } = planProgress(entries);
  // An empty `entries` means the plan *is* now empty (protocol `PlanData`), not that nothing
  // changed, so it says so rather than drawing a headless `0/0` over nothing.
  const summary = total === 0 ? "[plan] cleared" : `[plan] ${done}/${total}`;
  return (
    <Meta mono justify="left">
      <div className="font-medium">{summary}</div>
      {entries.map((entry, index) => (
        <div
          // Index in the key because a plan may legitimately hold two identically worded entries,
          // and the wire carries no entry identity at all - that absence is why a plan is a
          // replacement rather than a delta in the first place.
          key={`${index}:${entry.content}`}
          className={entry.status === "completed" ? "line-through opacity-60" : undefined}
        >
          {`[${PLAN_MARK[entry.status] ?? "?"}] ${entry.content}${entry.priority === "high" ? " (high)" : ""}`}
        </div>
      ))}
    </Meta>
  );
};

/** An event kind off the wire this build does not know. Prints the kind, as the old log did. */
const UnknownPart: DataMessagePartComponent<CadreUnknownData> = ({ data }) => <Meta mono>{data.kind}</Meta>;

/**
 * A rebind, as one grey line centred between the turns.
 *
 * Everything about it is deliberate and none of it is decoration. It goes through `Meta` like every
 * other aside, so it is centred, muted and small - visibly not something a participant said. It
 * carries **no `[status]` marker and no payload**: a model switch is a thing the reader did, one
 * click earlier, and showing them `{ tier, from, to }` for it was answering a question nobody had.
 * And it is prose rather than a wire phase, which is what lets it be translated at all; the model
 * name inside it is not, because that string is the machine's own and a person picked it by name.
 *
 * `lost` is the one thing that survived the cull, in words: a transition that gave something up has
 * to say so on the line, since the alternative is a reader who never finds out.
 */
const BindingChangedPart: DataMessagePartComponent<CadreBindingChangedData> = ({ data }) => {
  const t = useT();
  const target = data.target === "" ? t("session.transcript.bindingUnnamed") : data.target;
  const who = data.by;
  // Six literal keys rather than one composed from the branches, and it is the same reason as
  // before: the key space is typed, so a template literal would opt this call out of the check that
  // catches a renamed key at build time. The attributed and unattributed forms are separate strings
  // rather than one with a prefix glued on, because a translator needs the whole sentence — Chinese
  // puts the actor and the verb together in a way no interpolated fragment can express.
  const line =
    who === undefined
      ? data.restarted
        ? t("session.transcript.bindingRestarted", { target })
        : data.isModel
          ? t("session.transcript.bindingSwitchedModel", { target })
          : t("session.transcript.bindingSwitched", { target })
      : data.restarted
        ? t("session.transcript.bindingRestartedBy", { target, who })
        : data.isModel
          ? t("session.transcript.bindingSwitchedModelBy", { target, who })
          : t("session.transcript.bindingSwitchedBy", { target, who });
  const lost = data.lost === undefined || data.lost.length === 0
    ? undefined
    : t("session.transcript.bindingLost", { lost: data.lost.join(", ") });
  return <Meta>{lost === undefined ? line : `${line} ${lost}`}</Meta>;
};

/** The band, in whole days, inside which a weekday name still locates a day for a reader. */
const WEEKDAY_BAND_DAYS = 7;

const DAY_MS = 24 * 60 * 60_000;

/**
 * Whole calendar days between two **local midnights**, from `fromMs` up to `toMs`.
 *
 * `Math.round`, and it is the whole reason this is a function rather than a subtraction at the call
 * site. Two local midnights are *not* reliably 24 hours apart: a spring-forward day is 23 hours long
 * and an autumn one is 25, so `(to - from) === DAY_MS` is false for the day either side of every DST
 * transition — and the label that test picks is "Yesterday", so in half the world the transcript
 * would drop to a weekday name twice a year for no reason a reader could understand. A week is off
 * by the same hour, which would put a seven-day-old event in the weekday band or a six-day-old one
 * outside it.
 *
 * Rounding is exact rather than approximately right: the error is bounded by the largest DST shift
 * any zone applies (an hour, two in the handful that use a double shift), and rounding only goes
 * wrong past twelve. Written as a separate function so the arithmetic can be checked directly with
 * 23- and 25-hour spans, which no test running in a fixed timezone could otherwise produce.
 */
export function calendarDaysBetween(fromMs: number, toMs: number): number {
  return Math.round((toMs - fromMs) / DAY_MS);
}

/**
 * The centred line that says how much time passed before the run beneath it.
 *
 * `Meta`, like `BindingChangedPart` beside it, because the request was for "the same format" and
 * because it is the same *kind* of thing: an aside about the session rather than something a
 * participant said. Which is also why it carries no marker and no icon — a separator that draws
 * attention is a separator competing with the conversation it is punctuating.
 *
 * # Two forms, and the day is what chooses between them
 *
 * A gap **inside one day** prints the clock time alone. Repeating "Today" above every hour-long
 * pause is the same noise `binding_changed` was cut down for in #442: the reader already knows what
 * day it is, and the row would spend its width saying so.
 *
 * A **day change** has to name the day, because that is the fact the reader does not have. `Today` /
 * `Yesterday` / a weekday within the past week / otherwise a full date with the year — narrowing as
 * the distance grows, because "Tuesday" locates a day only while the reader still holds the week in
 * their head, and an archive can be opened years after it was written.
 *
 * # Everything numeric goes through `Intl`, with the UI's locale handed to it
 *
 * A clock time is not a translatable string — no catalog can hold "4:12 PM" against "16:12" — so the
 * formatter has to do it, and it has to be *told* the locale. Every `Intl` and `toLocale*` API falls
 * back to the **host** locale when given `undefined`, which would render a Chinese UI's timestamps
 * in English on an English machine and pass every English test while doing it. Only the two day
 * *words* come from the catalog, because those genuinely are words.
 *
 * `Date.now()` is read at render, so "Today" is answered against the reader's clock and their
 * timezone. It does not re-run at midnight — a window left open overnight keeps yesterday's label
 * until something else re-renders it. Accepted rather than overlooked: `relativeTime` in the session
 * list has the identical property, and a timer per divider to fix a label nobody is looking at costs
 * more than it buys.
 */
const TimeDividerPart: DataMessagePartComponent<CadreTimeDividerData> = ({ data }) => {
  const t = useT();
  const locale = useLocale();
  const at = Date.parse(data.at);
  // Unreachable from the converter, which refuses to emit a divider it could not parse a `ts` for.
  // Guarded rather than asserted: `Invalid Date` is what `Intl` would otherwise print here.
  if (Number.isNaN(at)) return null;
  const when = new Date(at);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(when);
  if (!data.dayChanged) return <Meta marker="data-cadre-time-divider">{time}</Meta>;

  const now = new Date();
  // Midnight to midnight, never `(now - at) / DAY`, which would call an event twenty-three hours ago
  // "today" whenever it happened to fall the other side of midnight — and see
  // `calendarDaysBetween` for why the span between two midnights cannot simply be divided.
  const startOfThatDay = new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const back = calendarDaysBetween(startOfThatDay, midnight);
  const day =
    back === 0
      ? t("session.transcript.timeToday")
      : back === 1
        ? t("session.transcript.timeYesterday")
        : back > 0 && back < WEEKDAY_BAND_DAYS
          ? new Intl.DateTimeFormat(locale, { weekday: "long" }).format(when)
          : new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", day: "numeric" }).format(when);
  return <Meta marker="data-cadre-time-divider">{t("session.transcript.timeOnDay", { day, time })}</Meta>;
};

/**
 * Every `DATA_PART` entry, keyed by the name assistant-ui will look up. Spelling the map out of
 * `DATA_PART` (rather than string literals) means adding a converter part type without a renderer
 * is a type error here, not an invisible transcript line at runtime.
 */
export const DATA_COMPONENTS: Record<string, DataMessagePartComponent> = {
  [partName(DATA_PART.status)]: StatusPart as DataMessagePartComponent,
  [partName(DATA_PART.thinking)]: ThinkingPart as DataMessagePartComponent,
  [partName(DATA_PART.transcriptLine)]: TranscriptLinePart as DataMessagePartComponent,
  [partName(DATA_PART.error)]: ErrorPart as DataMessagePartComponent,
  [partName(DATA_PART.permissionRequest)]: PermissionRequestPart as DataMessagePartComponent,
  [partName(DATA_PART.approvalResolved)]: ApprovalResolvedPart as DataMessagePartComponent,
  [partName(DATA_PART.permissionWithdrawn)]: PermissionWithdrawnPart as DataMessagePartComponent,
  [partName(DATA_PART.bindingChanged)]: BindingChangedPart as DataMessagePartComponent,
  [partName(DATA_PART.timeDivider)]: TimeDividerPart as DataMessagePartComponent,
  [partName(DATA_PART.plan)]: PlanPart as DataMessagePartComponent,
  [partName(DATA_PART.unknown)]: UnknownPart as DataMessagePartComponent,
};

/** A part type we emit but forgot to register would otherwise render nothing; say so instead. */
const DataFallback: DataMessagePartComponent = ({ name }) => <Meta mono>{`[${name}]`}</Meta>;

/*
  ## Rendering a part directly, and why this file owns the switch

  `AssistantMessage` no longer goes through `MessagePrimitive.Parts`: grouping *consecutive* tool
  calls (requirement 6) is impossible through a slot API that hands each part to a component
  independently, and folding a round's work away (requirement 5) needs to know a part's position in
  its message. So the loop moved into the transcript, and the knowledge of *what draws what* stayed
  here — beside the components, and beside `DATA_COMPONENTS`, which is derived from `DATA_PART`
  precisely so a new converter part type cannot vanish from the transcript silently.

  What made this safe to do is that none of the components above reads part-level context. They are
  pure prop functions, or (in `TranscriptUserText`'s case) read **message**-scoped selectors, which
  are still in scope inside `MessagePrimitive.Root`. Checked before committing to the approach; if a
  future part component reaches for `useMessagePartText` or a sibling, it will have to be passed what
  it needs instead.

  The casts below are the price. assistant-ui's part-component props carry streaming status and a
  runtime handle that no component here touches, and a `satisfies`-shaped object would have to invent
  both. Cast **at module level** rather than per render: a component identity rebuilt on every render
  is a different type to React, which would remount every row of the transcript on every commit — and
  with it every open/closed tool call.
*/
const TextPart = TranscriptText as unknown as (props: { text: string }) => ReactNode;
const ToolCallPart = TranscriptToolCall as unknown as (props: {
  toolName: string;
  argsText: string;
  result?: unknown;
  isError?: boolean;
  providerMetadata?: unknown;
}) => ReactNode;
type LooseDataComponent = (props: { data: unknown; name: string }) => ReactNode;

/** What `AssistantPart` needs of a part, read structurally like the selectors above. */
type RawPart = {
  type?: unknown;
  text?: unknown;
  data?: unknown;
  toolName?: unknown;
  argsText?: unknown;
  result?: unknown;
  isError?: unknown;
  providerMetadata?: unknown;
};

/**
 * Draw one part of a message.
 *
 * Returns `null` for a part type nothing here knows — an `image`, a `file`, a `source`, anything a
 * future library version adds. That is the same outcome `MessagePrimitive.Parts` gave for an
 * unregistered type and is deliberately *not* the same as the `data-*` case, which gets
 * {@link DataFallback} instead: a `data-*` part is **ours**, so one with no renderer is a bug in this
 * file and should say so on screen. A part type we never emit is not.
 *
 * The `data-*` name comes from {@link dataPartName} rather than being sliced off `type` here, because
 * the library rewrites `{ type: "data-cadre-error" }` to `{ type: "data", name: "cadre-error" }` and a
 * switch that knew only the converter's spelling drew nothing at all. That function is the one place
 * both shapes are understood.
 */
export function AssistantPart({ part }: { part: unknown }): ReactNode {
  const raw = (part ?? {}) as RawPart;
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "text") return <TextPart text={typeof raw.text === "string" ? raw.text : ""} />;
  if (type === "tool-call") {
    return (
      <ToolCallPart
        toolName={typeof raw.toolName === "string" ? raw.toolName : UNKNOWN_TOOL_NAME}
        argsText={typeof raw.argsText === "string" ? raw.argsText : ""}
        result={raw.result}
        {...(typeof raw.isError === "boolean" ? { isError: raw.isError } : {})}
        providerMetadata={raw.providerMetadata}
      />
    );
  }
  const name = dataPartName(part);
  if (name === undefined) return null;
  const Component = (DATA_COMPONENTS[name] ?? DataFallback) as unknown as LooseDataComponent;
  return <Component data={raw.data} name={name} />;
}

/*
  There is no `ASSISTANT_PART_COMPONENTS` any more. The agent's side goes through
  {@link AssistantPart} instead, because grouping consecutive tool calls is impossible through a slot
  map — see the note above that function. The **user** side still uses one: a human turn is a single
  text part with no grouping to do, and `MessagePrimitive.Parts` is the cheaper way to draw it.
*/
export const USER_PART_COMPONENTS = {
  Text: TranscriptUserText,
  data: { by_name: DATA_COMPONENTS, Fallback: DataFallback },
} as const;
