import { FOCUS_RING } from "../ui/focus.js";
import { ReplyCommandProvider } from "./replyCommands.js";
import { useRoundState } from "./Round.js";
import { useId, useMemo, useState, type ReactNode } from "react";
import { useAuiState } from "@cadre/assistant-ui-base";
import { Bug, ChevronDown, CircleAlert, FileText, Info, ScrollText, TriangleAlert, type LucideIcon } from "lucide-react";
import type {
  DataMessagePartComponent,
  TextMessagePartComponent,
} from "@cadre/assistant-ui-base";
import type { MentionRef } from "@cadre/protocol";
import { useLocale, useT, type MessageKey } from "../../i18n/index.js";
import type { TFunction } from "i18next";
import { cn } from "../../lib/utils.js";
import { MarkdownContent } from "../markdown/Markdown.js";
import { HeldNotice, MentionedText } from "./MentionedText.js";
import { CappedBlock, TranscriptToolCall } from "./ToolCall.js";
import { useFileLinkHost } from "./fileLinks.js";
import { ImageStrip } from "../chatImages/ChatImages.js";
import { useGalleryImages } from "./TurnSummary.js";
import { attachmentImages, baseName, isDrawnImage, splitAttachmentImages, type TurnImage } from "./turnImages.js";
import { AttachedFiles } from "../chatImages/AttachedFiles.js";
import { useViewer, isLocalInstallId, type ViewerIdentity } from "./viewer.js";
import {
  DATA_PART,
  UNKNOWN_TOOL_NAME,
  type CadreAttachment,
  type CadreAuthor,
  type CadrePluginOrigin,
  type CadreLogData,
  type LogLine,
  type CadrePlanData,
  type CadreSentPayload,
  type CadreThinkingData,
  type CadreTimeDividerData,
} from "./convert.js";
import { type LogLevel } from "./levels.js";
import { dataPartName } from "./rounds.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";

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
 * The measure for a row in the **machinery band** — a tool run, a log row, a thought — and the width
 * it actually takes.
 *
 * **It used to be `ml-2` in, and the indent is gone (#1094).** The band was drawn eight pixels right
 * of the speech it belongs to, on the theory that machinery sits *under* a turn. Measured against the
 * paragraph beside it that is not what it looked like: on a 1440px pane the prose's text started at
 * column + 4 and a tool run's icon at column + 12, so every quiet row in a conversation was visibly
 * out of line with the prose between it — the owner's "the tool use is a bit right of normal UI".
 * The band now hangs where the paragraph does, and `px-1` inside each row (its own, or its button's)
 * is what puts the two first glyphs on exactly the same pixel.
 *
 * **`w-full` is the half a `max-` cannot supply.** `AssistantMessage` is a flex column with
 * `items-start`, so every child is shrink-to-fit: a tool row was exactly as wide as its own truncated
 * headline and no wider, which on a wide pane left a 500px strip of machinery floating in a 2000px
 * column with the answer beside it running the full width. A `max-w` cannot fix that — it is a
 * ceiling, and the row was nowhere near it. Stretching is what makes a tool block use the pane the
 * reader sized, and with the indent gone the cap is the parent's own width rather than a `calc` of it.
 *
 * Written as literals rather than composed from `MEASURE`, because Tailwind extracts class names
 * from the source text and never sees an interpolated one.
 */
const BAND_MEASURE = "w-full max-w-full";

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

/**
 * A collapsible payload.
 *
 * Omitting `open` leaves the `<details>` **uncontrolled**, and that is load-bearing rather than a
 * convenience: React only rewrites the attribute when the prop it rendered last changes, so a block
 * whose `open` is computed from content that grows (a run of thinking, a streaming result) would
 * snap shut under a reader who had opened it, at whatever token crossed the threshold. With no prop
 * there is nothing to re-apply.
 *
 * `marker` is where the ▸ goes, and it exists because the browser's own marker sits **before** the
 * text and so indents the row by its own width. Down a column that is the ragged left edge
 * `ToolRun`'s header note describes: a log row with a payload began 12px right of one without, and
 * the raggedness encoded "this one can be opened" — which the glyph already says. `trailing` puts it
 * at the far end of the row instead, which is where `TranscriptToolCall` has always drawn it, so the
 * text of every machinery row starts in one place. The default stays `leading` for the one caller
 * that is not in that column: the full-input block under a human turn.
 */
function Disclosure({
  summary,
  body,
  open,
  marker = "leading",
}: {
  summary: ReactNode;
  body: string;
  open?: boolean;
  marker?: "leading" | "trailing";
}) {
  const trailing = marker === "trailing";
  // Names the summary from its own text and nothing else — see the `aria-labelledby` below.
  const labelId = useId();
  return (
    // `group` is what lets the summary's `::after` below read the `<details>`'s own `[open]` without
    // this becoming a controlled component — see above for why `open` is not a prop we can compute.
    <details open={open} className={cn("min-w-0", trailing ? "group" : undefined)}>
      <summary
        /*
          **The glyph is generated content, so the accessible name has to be pinned to the text.**

          A `<summary>`'s name is computed from its contents, and Chrome puts CSS generated content
          in that computation — so without this the row announces as "[warn] Vendor reply shape
          changed, black right-pointing small triangle", which is the arrow saying out loud what
          `aria-expanded` already says silently and correctly. A pseudo-element cannot be given
          `aria-hidden`, so the fix is from the other end: name the element after the span that
          holds the words, and the `::after` falls outside the name by construction.

          Only in the trailing form. The leading one keeps the browser's own marker, which is UA
          chrome and was never in the name to begin with.
        */
        {...(trailing ? { "aria-labelledby": labelId } : {})}
        className={cn(
          "cursor-pointer break-words rounded-sm",
          FOCUS_RING_ROW,
          // **Two declarations because two engines**, not because either is a guess. A `<summary>` is
          // `display: list-item`, so `list-style: none` is what suppresses its marker in Firefox and
          // in current Chromium; older WebKit draws the triangle through a `::-webkit-details-marker`
          // pseudo-element instead, which `list-style` does not reach. Dropping either one leaves a
          // native leading marker beside the trailing one on the engine it covered.
          //
          // The replacement is drawn in `::after` rather than in a span, and that is not a style
          // preference. The glyph has to change with the element's own `open` state, which an
          // uncontrolled `<details>` will not tell React — so a span means rendering *both* and
          // hiding one in CSS, and jsdom does not apply CSS: the row's `textContent` becomes
          // `[warn] …▸▾`, which is what a copied transcript and every text assertion would then say.
          // A pseudo-element is out of the text tree entirely, which is the property wanted.
          //
          // The glyphs are written literally rather than as `\25B8` escapes, and that is the whole
          // of why this works: Tailwind extracts class names from the **source text**, so the string
          // it reads has to be the string the browser gets. A `'\\25B8'` in the JSX is `\25B8` at
          // runtime and `\\25B8` on disk — two different class names, and the one Tailwind emits is
          // not the one on the element. It fails silently as `content: ""`, which looks exactly like
          // a marker that was never wanted.
          trailing
            ? "flex list-none items-start gap-1.5 [&::-webkit-details-marker]:hidden"
              + " after:shrink-0 after:opacity-60 after:content-['▸'] group-open:after:content-['▾']"
            : undefined,
        )}
      >
        {trailing ? (
          <span id={labelId} className="min-w-0 flex-1">
            {summary}
          </span>
        ) : (
          summary
        )}
      </summary>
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
export function TranscriptText({ text, partIndex }: { text: string; partIndex?: number | undefined }) {
  const messageId = useAuiState((state) => state.message.id);
  const { running, settled } = useRoundState();
  return <div data-turn="assistant" className={cn(MEASURE, "min-w-0 break-words px-1 text-sm leading-relaxed text-foreground")}>
    <ReplyCommandProvider messageId={messageId} part={partIndex ?? -1} settled={partIndex !== undefined && settled === true && !running}>
      <MarkdownContent text={text} />
    </ReplyCommandProvider>
  </div>;
};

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
 * The plugin origin as a **string**, for the reason stated above: `useAuiState` memoizes on selector
 * identity and settles with `Object.is`, so returning the object would report a change on every
 * tick and re-render the bubble. `""` is "no plugin", and the caller parses once in a memo.
 */
const selectPluginOriginJson = (state: TurnState): string => {
  const origin = (state.message as MessageLike | undefined)?.metadata?.custom?.["pluginOrigin"];
  return typeof origin === "object" && origin !== null ? JSON.stringify(origin) : "";
};

const selectAutomationOrigin = (state: TurnState): string => {
  const origin = (state.message as MessageLike | undefined)?.metadata?.custom?.["automationOrigin"];
  return typeof origin === "string" ? origin : "";
};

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
  /**
   * The plugin that composed this turn, when one did — see `UserMessageData.pluginOrigin`.
   *
   * The attribution the protocol change was paid for: it rides the event, so a *second* viewer and a
   * reader who restarts both see that this turn came from a plugin rather than from a person, which
   * a badge drawn by the sender's own window could never give them.
   */
  plugin?: CadrePluginOrigin;
  /**
   * CADRE's own automation class, when the turn was not a person's and not a plugin's — `loop_fire`
   * or `goal_continuation` today, and any member a newer daemon adds.
   *
   * Carried as the raw string because `AutomationOrigin` is an open enum: a value this build has
   * never heard of must be *reported* rather than dropped, and the renderer names the two it knows
   * and falls back to a neutral sentence for the rest.
   */
  automation?: string;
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
export type { CadrePluginOrigin };

export function useUserTurn(): UserTurn {
  const authorId = useAuiState(selectAuthorId);
  const authorName = useAuiState(selectAuthorName);
  const grouped = useAuiState(selectGroupedWithPrevious);
  const pluginOriginJson = useAuiState(selectPluginOriginJson);
  const automation = useAuiState(selectAutomationOrigin);
  const attribution = useMemo(() => ({
    ...(pluginOriginJson.length === 0 ? {} : { plugin: JSON.parse(pluginOriginJson) as CadrePluginOrigin }),
    ...(automation.length === 0 ? {} : { automation }),
  }), [pluginOriginJson, automation]);
  const viewer = useViewer();
  return { ...resolveUserTurn(authorId, authorName, viewer), grouped, ...attribution };
}

/**
 * Whose turn this is and what to call its author - the whole rule, as a pure function.
 *
 * Shared by the heading (`useUserTurn`) and the screen-reader announcer, which reads the tail
 * outside any message context: two copies drifted once already, so that one said a name the
 * heading said "You" for. `name` empty means nobody could establish one.
 */
export function resolveUserTurn(
  authorId: string,
  authorName: string,
  viewer: ViewerIdentity,
): { name: string; userId: string; mine: boolean } {
  const { userId: viewerUserId, ownsUnattributed = false, unattributedAuthor, ownsLocalInstallTurns = false, onlyHumanIsReader = false } = viewer;
  // Local: the reader is the only human there is. See `ViewerIdentity.onlyHumanIsReader`.
  if (onlyHumanIsReader) return { name: authorName || authorId, userId: authorId, mine: true };
  // Name as well as id: a turn carrying only a display name is still attributed to *somebody*, so
  // it must not fall through to the session-level rule and be claimed by the reader.
  const attributed = authorId.length > 0 || authorName.length > 0;
  /*
    **The name is what licenses the substitution, not the id.** An owner id with no display name
    behind it (the relay could not read the user row) is not something this can head a turn with,
    and passing the id alone was actively worse than passing nothing. So the two travel together or
    not at all. A stamped author always wins: the owner is an inference about the host, a stamped
    author is a fact about the message.
  */
  if (!attributed && unattributedAuthor?.name !== undefined && unattributedAuthor.name.length > 0) {
    // `mine` is still the session's answer: the provider withholds the name for the reader's own
    // machine precisely so that `You` survives.
    return { name: unattributedAuthor.name, userId: unattributedAuthor.userId ?? "", mine: ownsUnattributed };
  }
  return {
    // No placeholder: a turn with no attribution at all says nothing here; the label decides.
    name: authorName || authorId,
    userId: authorId,
    // An unknown viewer means "not mine" - see `viewer.tsx` for why that is the safe direction.
    mine: attributed
      ? (viewerUserId !== undefined && authorId.length > 0 && authorId === viewerUserId)
        // A turn a local install wrote on this machine: the reader's, whichever install it was.
        || (ownsLocalInstallTurns && isLocalInstallId(authorId))
      : ownsUnattributed,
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

/*
  The attachments on this turn, by a **key** rather than as the array, for the reason above
  `selectMentionsJson` — but not by serialising them, which for an image is megabytes of base64 on
  every tick. Each attachment's key is its SHA-256 (or, for one never seen, what it is and why it is
  missing), and the arrays are kept in a small table under that key for the bubble to look up.
  Bounded, so a long archive scrolled end to end does not keep every image it ever showed.
*/
const ATTACHMENTS_BY_KEY = new Map<string, readonly CadreAttachment[]>();
const ATTACHMENTS_KEPT = 256;

const selectAttachmentsKey = (state: TurnState): string => {
  const raw = (state.message as MessageLike | undefined)?.metadata?.custom?.["attachments"];
  if (!Array.isArray(raw) || raw.length === 0) return "";
  const attachments = raw as readonly CadreAttachment[];
  // Everything that changes what is drawn is in the key, not only the bytes' address: the same image
  // can be kept by one archive and over the budget of another, and must not be shown as the first.
  // Bytes without an address are told apart by their length and both ends.
  const key = attachments
    .map((a) =>
      [
        a.id ?? "",
        a.mediaType,
        a.name ?? "",
        a.size ?? "",
        a.missing ?? "",
        a.base64 === undefined ? "" : `${a.base64.length}:${a.base64.slice(0, 24)}:${a.base64.slice(-24)}`,
      ].join("|"),
    )
    .join(",");
  // Re-set on every read, so the entry is the newest and survives eviction while it is on screen.
  ATTACHMENTS_BY_KEY.delete(key);
  ATTACHMENTS_BY_KEY.set(key, attachments);
  if (ATTACHMENTS_BY_KEY.size > ATTACHMENTS_KEPT) {
    const oldest = ATTACHMENTS_BY_KEY.keys().next().value;
    if (oldest !== undefined) ATTACHMENTS_BY_KEY.delete(oldest);
  }
  return key;
};

const selectSentFullText = (state: TurnState): string => sentOf(state.message)?.fullText ?? "";
const selectSentInjectedChars = (state: TurnState): number =>
  (sentOf(state.message)?.injected ?? []).reduce((n, span) => n + span.chars, 0);

/*
  A human turn used to be clamped to a 240-character `previewOf` cut, behind a "Show the whole
  prompt" toggle. **The owner removed it (2026-10-01): "always show full user prompt".** The
  reasoning behind the constant is worth keeping because it is what would argue for bringing it
  back, and because the number it cites is why a re-measure rather than the same 240 would be
  needed: over a real 46-turn transcript the largest human turns *after* injected material is
  stripped were 499, 427, 358, 338 and 290 characters.

  What that got wrong is the thing the reader is doing. A transcript is read top-down as it
  arrives, and the reader of a long prompt *is* its author: the wall is the message, and folding it
  behind a control they must press on every turn costs more than the scroll it saves. The preview
  also had to stay plain text rather than markdown - a cut at a character count lands inside an
  unterminated fence or table often enough to matter - so expanding changed how the same words were
  drawn. Now every human turn is markdown, at every length.
*/

/**
 * A human turn's text: a bubble, the whole prompt, over the one disclosure that must never be
 * confused with the text itself.
 *
 * **"What I typed" and "what the model received" are different questions**, and the second still
 * has its own control - the `fullText` disclosure below, which appears only when the payload
 * genuinely differs from the typed text (a slash command expanded, an AGENTS.md prepended) and
 * which is the only thing that can answer "what was the agent actually sent". Collapsing the two
 * into one control would re-create the bug where injected machine output reads as something a
 * person said.
 *
 * The first no longer has one: the prompt clamp was removed (#1078), so what is drawn here is the
 * whole turn at every length, as markdown. `UserMessage` aligns the column (`items-end` for the
 * reader's own turns) and every element here is bounded by `MEASURE`. Bounded, not fixed - a bubble
 * is still as wide as its content, so a turn whose lines all happen to be short does not become a
 * full-width slab. Nothing *moves* when a turn arrives, which is the property that matters.
 */
export const TranscriptUserText: TextMessagePartComponent = ({ text: sent }) => {
  const { mine } = useUserTurn();
  const t = useT();
  const fullText = useAuiState(selectSentFullText);
  const injectedChars = useAuiState(selectSentInjectedChars);
  const mentionsJson = useAuiState(selectMentionsJson);
  const automationOrigin = useAuiState(selectAutomationOrigin);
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
  /*
    Image attachments are drawn as images. `withAttachments` sent them as trailing absolute paths
    under `.cadre/attachments/`, which is what the agent needed; the reader needs the picture. Only
    with a session to read them from, and never for a held turn, whose mention offsets index the
    text as sent.
  */
  const host = useFileLinkHost();
  const split = useMemo(
    () => (host === undefined || held ? { text: sent, paths: [] as string[] } : splitAttachmentImages(sent)),
    [host, held, sent],
  );
  const text = split.text;
  /*
    What an archive carried of the turn: a pasted image is drawn with the staged ones, and
    everything else — a document, or anything the archive did not keep — is listed under them, so a
    turn that had something attached never reads as one that had nothing.
  */
  const attachmentsKey = useAuiState(selectAttachmentsKey);
  const carried = useMemo(() => (attachmentsKey === "" ? [] : (ATTACHMENTS_BY_KEY.get(attachmentsKey) ?? [])), [attachmentsKey]);
  const carriedImages = useMemo(() => attachmentImages(carried, `carried:${attachmentsKey}`, t("session.images.attachments")), [carried, attachmentsKey, t]);
  const carriedFiles = useMemo(() => carried.filter((attachment) => !isDrawnImage(attachment)), [carried]);
  const attached = useMemo<TurnImage[]>(
    () => [
      ...split.paths.map((path): TurnImage => ({ kind: "file", key: `attachment:${path}`, path, name: baseName(path) })),
      ...carriedImages,
    ],
    [split.paths, carriedImages],
  );
  const attachedImages = useGalleryImages(attached);
  if (automationOrigin === "reply_command") return <details className="max-w-full rounded border border-border p-2 text-xs text-muted-foreground" data-command-result>
    <summary className={`cursor-pointer rounded ${FOCUS_RING}`}>{t("misc.replyCommand.result")}</summary>
    <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words" tabIndex={0}>{sent}</pre>
  </details>;
  return (
    <>
    {text.length > 0 || (attachedImages.length === 0 && carriedFiles.length === 0) ? (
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
        // `--ring` is the primary colour in every built-in theme, so a focus ring on a link inside
        // this bubble drew primary on primary: none. Inside it the ring is the bubble's own text
        // colour, which the theme already measures against the fill.
        mine ? "bg-primary text-primary-foreground [--ring:var(--primary-foreground)]" : "bg-primary/25 text-foreground",
      )}
    >
      {/*
        **Every human turn is markdown now, at every length (#1078).** The branch that used to sit
        here drew a `previewOf` cut as *plain text*, and not as an oversight: a cut at a character
        count is not a character-local grammar, so cutting at 240 lands inside an unterminated fence
        or table about as often as a long prompt contains one - and an unterminated fence swallows
        everything after it, which is a worse lie than showing three backticks. Sanitizing the cut
        was the other option and is strictly guesswork about text the reader has not asked to see.

        With no cut there is no half-parsed markdown to avoid, so the two branches collapse into one
        and the trade that comment recorded - expanding changed how the same text was drawn - is
        gone with it.
      */}
      {held ? (
        // A held turn is drawn as **linked plain text, never markdown**. Two reasons, and the second
        // is the load-bearing one: the whole content of such a message is typically one sentence
        // addressed to a person, so markdown buys nothing; and a mention has to be an interactive
        // element at a known offset, which a markdown renderer is free to re-wrap, re-order or drop.
        // Handing those offsets to a renderer that may not honour them is how a link ends up over
        // the wrong words.
        <MentionedText text={text} mentions={mentions} />
      ) : (
        // See `BUBBLE_PROSE`: prose sets its own colour, and inside a filled bubble that is the
        // wrong one.
        <MarkdownContent text={text} className={BUBBLE_PROSE} />
      )}
    </div>
    ) : null}
      {attachedImages.length > 0 ? (
        <ImageStrip
          images={attachedImages}
          label={t("session.images.attachments")}
          className={cn(MEASURE, "justify-end")}
        />
      ) : null}
      {carriedFiles.length > 0 ? <AttachedFiles attachments={carriedFiles} className={cn(MEASURE, "justify-end")} /> : null}
      {/* The fact that matters is not "this mentions somebody" - the `@` says so - but "the model
          has not been told this", which is invisible and changes how the rest of the conversation
          should be read. */}
      {held ? <HeldNotice /> : null}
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

/*
  `tool_call`, with its result folded in by the converter, is drawn by `ToolCall.tsx` (#1029): a quiet
  header line per call, a wrapped card when opened, and the two extension slots in `toolRowSlots.tsx`.
  Re-exported so the transcript's imports did not have to move.
*/
export { TranscriptToolCall };

/**
 * A quiet aside between turns: small, muted, and in a centred column, so it is legible but never
 * mistaken for something a participant said.
 *
 * **What is left here is the time separator, and that is the whole list.** This used to draw every
 * machinery row — the `[level]` log rows, the plan, the unregistered-part fallback — and it drew
 * them in a `max-w-[min(75ch,92%)]` box centred in the pane, which on a 1024px scenario put them
 * between 283px and 491px from the left edge while every tool row began at 61px. That is the "too
 * much space on the left" the change this comment accompanies is about, and it is why those callers
 * moved to {@link MachineryRow}. A rule across the middle of the page is what centring is *for*, and
 * a separator between two days is the one thing here that is one.
 *
 * So the `mono` and `justify` switches are **gone rather than defaulted**: with one caller passing
 * neither, they were two configuration points describing a choice nobody makes any more, and an
 * option no call site exercises is an option nothing tests. The reason `justify` existed is recorded
 * where the decision now lives — a bare marker reads as an aside when it is centred and several
 * lines of prose do not — so a future row that needs the choice can find the argument for it in
 * `MachineryRow` rather than inherit an untested branch.
 */
function Meta({
  className,
  marker,
  children,
}: {
  className?: string;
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
          "min-w-0 max-w-[min(75ch,92%)] whitespace-pre-wrap break-words text-center text-xs leading-relaxed",
          className ?? "text-muted-foreground",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * Everything in the transcript that is machinery rather than speech, in the tool block's own column.
 *
 * # One left edge, because a ragged one encodes nothing
 *
 * A reader scans the left edge of a transcript for "what happened next". Before this there were four
 * indents down that edge: a tool row at `ml-2`, a centred `[info]` line at whatever width its own
 * text happened to be, a left-justified `[warn]` inside a centred 75ch box, and a `[plan]` block
 * somewhere else again. None of that raggedness carried information — a log row and a plan and a
 * tool call are the same *kind* of thing, and the marker in front of each already says which — so it
 * was a quarter of the pane of empty grey charged for nothing. This is `TranscriptToolCall`'s
 * geometry, borrowed verbatim: {@link BAND_MEASURE} so the row ends flush with the speech it belongs
 * to, monospace at `text-xs`.
 *
 * **And the shared indent those rows were pulled onto is now gone too (#1094)** — the band hangs on
 * the prose's own edge, so a log row lines up with a paragraph and not merely with a tool run. The
 * four pixels between this row's box and its first glyph come from the row's own `px-1`, the same
 * ones a paragraph's wrapper supplies.
 *
 * # Aligned with the tool rows, never folded in among them
 *
 * The indent is all that is borrowed. None of these rows is a tool call, and none of them belongs
 * inside a {@link ToolRun}: a reader collapsing a run's calls would otherwise take the session's own
 * errors and warnings down with them. `e2e/log-row-alignment.spec.ts` holds both halves, and it has
 * to be an e2e spec — jsdom reports every box as 0×0, so a unit test can only assert that a class
 * name is in a list, which is exactly what the old centring hid behind.
 *
 * `kind` lands in `data-machinery-row` and is the handle those specs select on: the log's level, the
 * literal `plan`, or an unregistered part's name. All three are untranslated, so it is stable across
 * locales in a way the row's words are not.
 *
 * # No `min-w-0`, and that is checked rather than assumed
 *
 * `Meta` carried one and this does not, which an outside review read as a dropped guard against a
 * long unbroken payload — a URL, a base64 blob, a single-token stack frame — forcing the row wider
 * than the column. It does not: the automatic minimum size that `min-width: auto` stands for applies
 * to a flex item's **main** axis, and the parent here is a *column*, so the horizontal minimum is
 * zero already. The width is set outright (`w-full`, capped by {@link BAND_MEASURE}) and
 * `overflow-wrap: break-word` breaks the token to fit it.
 *
 * Measured rather than reasoned, because that argument is one `flex-direction` away from being
 * wrong: a 400-character unbroken token leaves the row at the column's edges with
 * `scrollWidth === clientWidth` and adds no horizontal scroll to the viewport. `e2e/log-row-
 * alignment.spec.ts` reproduces it, so the day this parent becomes a row the test says so.
 */
function MachineryRow({
  kind,
  className,
  children,
}: {
  kind: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-machinery-row={kind}
      className={cn(
        BAND_MEASURE,
        // `px-1` here, not on the parent: the row is the thing that hangs where a paragraph does, and
        // the paragraph's own wrapper supplies the same four pixels. See BAND_MEASURE.
        "px-1 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed",
        className ?? "text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}

/**
 * How a level paints, and the only place a level becomes a colour.
 *
 * `info` gets `Meta`'s own default (`text-muted-foreground`) rather than a colour of its own,
 * because it is the tier the transcript is read at: colouring the common case leaves nothing for
 * the uncommon one to stand out against. `debug` and `trace` dim *below* the default, so a reader
 * who has lowered the level can still tell the rows they asked for extra from the rows they always
 * had.
 */
/**
 * One {@link LogLine}, translated.
 *
 * `keyValues` is resolved **first**: an interpolation slot whose fallback is itself prose ("a new
 * binding") has to be translated before it is substituted, or an English fragment lands in the
 * middle of a Chinese sentence. See `LogLine` in `convert.ts` for why the converter cannot do it.
 *
 * The interpolating call goes through a widened signature, and the reason is worth stating because
 * it looks like a hole and is not: `t`'s typed overloads resolve a *literal* key against that key's
 * own placeholder set, and `entry.key` is the whole `MessageKey` union — most of whose members take
 * no placeholders at all, so no overload accepts a values object for it. The key stays typed as
 * `MessageKey`, so a renamed catalog entry is still a build error at the place it is written; only
 * the placeholder check is given up, and it was never available for a union in the first place.
 */
function translateLine(t: TFunction, entry: LogLine): string {
  if (entry.values === undefined && entry.keyValues === undefined) return t(entry.key);
  const resolved: Record<string, string> = { ...entry.values };
  for (const [name, value] of Object.entries(entry.keyValues ?? {})) {
    resolved[name] =
      typeof value === "string"
        ? t(value)
        : (t as unknown as (key: MessageKey, values: Record<string, string>) => string)(
            value.key,
            value.values,
          );
  }
  return (t as unknown as (key: MessageKey, values: Record<string, string>) => string)(
    entry.key,
    resolved,
  );
}

const LEVEL_CLASS: Readonly<Record<LogLevel, string>> = {
  error: "font-medium text-destructive",
  warn: "text-warn",
  info: "text-muted-foreground",
  // Muted, not faded: `opacity-70` on muted ink measured 2.7:1 on the light surfaces. The level
  // label, the order and the quieter default level already say these are the chatty ones.
  debug: "text-muted-foreground",
  trace: "text-muted-foreground",
};

const LEVEL_ICON: Readonly<Record<LogLevel, LucideIcon>> = {
  error: CircleAlert,
  warn: TriangleAlert,
  info: Info,
  debug: Bug,
  trace: ScrollText,
};

/**
 * Session activity uses the tool-call header and panel geometry. Severity stays readable for
 * warnings/errors and in accessible names; routine rows do not carry logger prefixes.
 */
const LogPart: DataMessagePartComponent<CadreLogData> = (props) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  /*
    **The generic does not actually narrow, and this cast is not laziness.**
    `DataMessagePartProps<T>` is `MessagePartState & DataMessagePart<T>`, and `MessagePartState` is
    a union that *already contains* `DataMessagePart<any>` — so the intersection resolves `data` to
    `any & CadreLogData`, which is `any`. Every other part component in this file has the same
    untyped `data` and gets away with it because none of them index with it or pass it to a
    callback; this one does both, so `noImplicitAny` is what surfaced the problem rather than a
    reader noticing. Narrowed once, here, so the body below is genuinely checked.
  */
  const data = props.data as CadreLogData;
  // A translated sentence per line, joined with a space. Two lines happen for one payload only - a
  // rebind that gave something up - and a translator needs each sentence whole, which is why the
  // converter hands over keys rather than an assembled string.
  const text = data.lines.map((entry) => translateLine(t, entry)).join(" ");
  // No label for this phase, so the vendor's own word is drawn verbatim. That is the
  // honest rendering of a subtype nobody has classified: it is the string a reader can search the
  // vendor's source for, where an invented English sentence would be worse than useless.
  const bare = text === "" ? data.phase ?? data.kind : undefined;
  const body = data.body;
  // A `note` is the emitter's own sentence and belongs on the line - see `CadreLogData.note`.
  const note = data.note;
  const head = bare ?? text;
  const prose = note === undefined ? head : `${head} ${note}`;
  const severity = t(`session.transcript.log.level.${data.level}` as MessageKey);
  const summary = data.lines.some(({ key }) => [
    "session.transcript.log.awaySummary",
    "session.transcript.log.compactSummary",
    "session.transcript.log.compacted",
  ].includes(key));
  if (summary && body !== undefined) {
    return (
      <section aria-label={head} data-session-summary className={cn(MEASURE, "min-w-0 break-words px-1 text-sm leading-relaxed text-foreground")}>
        <MarkdownContent text={body} />
      </section>
    );
  }
  const Icon = summary
    ? FileText
    : LEVEL_ICON[data.level];
  const important = data.level === "warn" || data.level === "error";
  const header = (
    <>
      <span title={severity} className="shrink-0">
        <Icon aria-hidden data-log-icon className={cn("h-3.5 w-3.5", LEVEL_CLASS[data.level])} />
      </span>
      <span className={cn("shrink-0", important ? LEVEL_CLASS[data.level] : "sr-only")}>{`${severity}: `}</span>
      <span data-log-label className={body === undefined || note !== undefined || important ? "min-w-0 [overflow-wrap:anywhere]" : "min-w-0 truncate"}>
        {prose}
      </span>
    </>
  );
  return (
    <div data-machinery-row={data.level} className={cn(BAND_MEASURE, "min-w-0 font-sans text-xs leading-relaxed text-muted-foreground")}>
      {body === undefined ? (
        <div data-log-header className="flex min-w-0 items-start gap-1.5 px-1 py-0.5">
          {header}
        </div>
      ) : (
        <button
          type="button"
          data-log-header
          ref={anchor.ref}
          aria-expanded={open}
          {...(open ? { "aria-controls": bodyId } : {})}
          title={prose}
          onClick={() => anchor.hold(() => setOpen((was) => !was))}
          className={cn(
            "flex w-full min-w-0 gap-1.5 rounded-sm px-1 py-0.5 text-left hover:bg-accent/60 hover:text-foreground",
            note === undefined && !important ? "items-center" : "items-start",
            FOCUS_RING_ROW,
          )}
        >
          {header}
          <ChevronDown aria-hidden className={cn("h-3.5 w-3.5 shrink-0 opacity-60 transition-transform motion-reduce:transition-none", open ? undefined : "-rotate-90")} />
          <span aria-hidden className="flex-1" />
        </button>
      )}
      {body !== undefined && open ? (
        <div id={bodyId} data-log-card className="mb-1.5 mt-1 min-w-0 overflow-hidden rounded-md border border-border bg-muted/40 px-3 py-2 font-mono">
          <CappedBlock text={body} label={prose} />
        </div>
      ) : null}
    </div>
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
 * borrows the tool block's geometry instead — {@link BAND_MEASURE}, which since #1094 is the
 * paragraph's own edge rather than an indent under it — and skips the fill, because thought is not
 * machinery. The `✻` therefore lines up with the first letter of the answer it precedes.
 *
 * Collapsed by default, and `useState` rather than an `open` computed from the content, for the
 * reason `Disclosure` documents: a run that is still growing would otherwise snap shut under a
 * reader who had opened it, at whatever token crossed the threshold.
 */
/**
 * The thoughts a reader has opened, by identity, so an opened thought stays open when it moves.
 *
 * A thought can change parent as a turn streams in: it is drawn on its own until a tool call arrives
 * after it, and then it is drawn inside that call's run, because the run's header shows it (#1029).
 * Moving between parents remounts the component, and a `useState` alone would snap an opened thought
 * shut under the reader. Keyed on where the thought started and how it began, which is what identifies
 * one; a module-level set rather than the persisted round memory, because this is a transient reading
 * aid and not a preference worth storing.
 */
const OPENED_THOUGHTS = new Set<string>();

function thoughtKey({ segments, startedAt }: CadreThinkingData): string {
  return `${startedAt}\u0000${(segments[0] ?? "").slice(0, 80)}`;
}

const ThinkingPart: DataMessagePartComponent<CadreThinkingData> = ({ data }) => {
  const t = useT();
  const key = thoughtKey(data);
  const [open, setOpenState] = useState(() => OPENED_THOUGHTS.has(key));
  const setOpen = (next: (was: boolean) => boolean): void =>
    setOpenState((was) => {
      const value = next(was);
      if (value) OPENED_THOUGHTS.add(key);
      else OPENED_THOUGHTS.delete(key);
      return value;
    });
  const meta = thinkingMeta(data);
  // `aria-expanded` on a button that controls nothing nameable is half a statement: the clamp is
  // visual only, so the body is in the tree either way and a reader hearing "collapsed" needs to be
  // able to find what that refers to. `useId` rather than the message id, which this part is not given.
  const bodyId = useId();
  return (
    <div
      className={cn(
        BAND_MEASURE,
        // The declarations `Meta` used to supply, now that this no longer goes through it. `px-1`
        // matches the paragraph's wrapper, so the `✻` sits on the prose's own left edge (#1094).
        "px-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        className={`flex w-full items-center gap-1.5 rounded-sm text-left hover:text-foreground ${FOCUS_RING_ROW}`}
        onClick={() => setOpen((was) => !was)}
      >
        <span aria-hidden>{"✻"}</span>
        <span className="font-medium">{t("session.transcript.thinking")}</span>
        {meta === undefined ? null : <span className="text-muted-foreground">{meta}</span>}
      </button>
      {/* `line-clamp-3` is what bounds it, and it has to come off when the reader expands, or the
          clamp keeps winning over the taller content. */}
      <div id={bodyId} className={cn("mt-0.5", open ? undefined : "line-clamp-3")}>{data.segments.join("\n\n")}</div>
    </div>
  );
};

/**
 * The agent's plan draws **nothing** in the transcript (#1063).
 *
 * The goals live in the Summary card only — the owner's words were "remove the frame of subagents
 * and goals and put everything in the right-top small panel". An earlier version kept a one-line
 * `[plan] 2/5` here as a record that the plan moved; that line is the frame the owner meant, and in
 * multi-panel mode (card hidden by default) it was the only plan on screen, reading as the plan
 * itself rather than as a pointer to it.
 *
 * Still **registered** in `DATA_COMPONENTS`, deliberately: an unregistered `data-*` part falls
 * through to `DataFallback`, which draws a loud `[data-cadre-plan]` row — the opposite of the ask.
 * The converter keeps emitting the part (and keeps hiding the `TodoWrite` it replaces), so the
 * transcript model is unchanged and the card reads the same events it always did.
 */
const PlanPart: DataMessagePartComponent<CadrePlanData> = () => null;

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
 * The centred line above a human turn: when the reader said it.
 *
 * `Meta`, like `BindingChangedPart` beside it, because the request was for "the same format" and
 * because it is the same *kind* of thing: an aside about the session rather than something a
 * participant said. Which is also why it carries no marker and no icon — a separator that draws
 * attention is a separator competing with the conversation it is punctuating.
 *
 * **Only a human turn carries one.** The converter emits these from its `user_message` case alone,
 * so nothing here has to know that: the agent's own words would read as the agent's time, and the
 * round header directly above already says when the turn ended.
 *
 * # Two forms, and the day is what chooses between them
 *
 * A turn that is **today, for the reader** prints the clock time alone. Repeating "Today" above
 * every hour-long pause is the same noise `binding_changed` was cut down for in #442: the reader
 * already knows what day it is, and the row would spend its width saying so.
 *
 * Every other day names itself, because that is the fact the reader does not have.
 * `Today` / `Yesterday` / a weekday within the past week / otherwise a date — narrowing as the
 * distance grows, because "Tuesday" locates a day only while the reader still holds the week in
 * their head, and an archive can be opened years after it was written.
 *
 *   - today:      `14:32`
 *   - yesterday:  `Yesterday 14:32`
 *   - this week:  `Tuesday 14:32`
 *   - older:      `Sep 27, 14:32` — `Intl`'s own convention for the locale, which is
 *                 `9月27日 14:32` in zh-CN
 *
 * The date branch prints **no year**, unlike the `{{day}} at {{time}}` form it replaces: a year is
 * wrong for the overwhelming majority of transcripts, which are read within days of being written.
 * An archive opened years later is the case that loses, and it loses by the reader opening a second
 * thing — the session list, the provenance card — to find out. A wrong-looking row in every ordinary
 * transcript is the worse trade.
 *
 * # The day is measured in the **reader's** zone, at render
 *
 * `dayChanged` off the divider says only what was true where the converter ran; a transcript
 * decrypted in a browser thousands of miles away is the case that makes the difference, and it is
 * why the day word is decided here against `Date.now()` rather than carried on the wire.
 *
 * It does not re-run at midnight — a window left open overnight keeps yesterday's label until
 * something else re-renders it. Accepted rather than overlooked: `relativeTime` in the session list
 * has the identical property, and a timer per divider to fix a label nobody is looking at costs
 * more than it buys.
 *
 * # Everything numeric goes through `Intl`, with the UI's locale handed to it
 *
 * A clock time is not a translatable string — no catalog can hold "4:12 PM" against "16:12" — so the
 * formatter has to do it, and it has to be *told* the locale. Every `Intl` and `toLocale*` API falls
 * back to the **host** locale when given `undefined`, which would render a Chinese UI's timestamps
 * in English on an English machine and pass every English test while doing it. The one word that
 * comes from the catalog is `timeYesterday`, because that genuinely is a word.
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

  const now = new Date();
  // Midnight to midnight, never `(now - at) / DAY`, which would call an event twenty-three hours ago
  // "today" whenever it happened to fall the other side of midnight — and see
  // `calendarDaysBetween` for why the span between two midnights cannot simply be divided.
  const startOfThatDay = new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const back = calendarDaysBetween(startOfThatDay, midnight);

  // Today is the only case that needs no day at all, and the only one measured from the reader's own
  // clock rather than from the converter's flag — see the docblock.
  if (back === 0) return <Meta marker="data-cadre-time-divider">{time}</Meta>;
  /*
    `back` is negative for a stamp later than this machine's clock — a peer whose clock runs ahead, a
    transcript from the future relative to a system time that is behind. It falls through to the
    plain date, which is a true thing to say about the instant and does not claim to locate it in
    the reader's week.
  */
  const day =
    back === 1
      ? t("session.transcript.timeYesterday")
      : back > 0 && back < WEEKDAY_BAND_DAYS
        ? new Intl.DateTimeFormat(locale, { weekday: "long" }).format(when)
        : new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(when);
  // `data.dayChanged` is deliberately not read. It records the converter's decision — was the day
  // the trigger — and what the reader needs to know is whether the turn was *today*, which is a
  // question about their clock and not about the message before this one.
  return <Meta marker="data-cadre-time-divider">{`${day} ${time}`}</Meta>;
};

/**
 * Every `DATA_PART` entry, keyed by the name assistant-ui will look up. Spelling the map out of
 * `DATA_PART` (rather than string literals) means adding a converter part type without a renderer
 * is a type error here, not an invisible transcript line at runtime.
 */
export const DATA_COMPONENTS: Record<string, DataMessagePartComponent> = {
  [partName(DATA_PART.log)]: LogPart as DataMessagePartComponent,
  [partName(DATA_PART.thinking)]: ThinkingPart as DataMessagePartComponent,
  [partName(DATA_PART.timeDivider)]: TimeDividerPart as DataMessagePartComponent,
  [partName(DATA_PART.plan)]: PlanPart as DataMessagePartComponent,
};

/**
 * A part type we emit but forgot to register would otherwise render nothing; say so instead.
 *
 * In the machinery column with the rest of them: it is a `[bracket]` row in the same vocabulary, and
 * the one row whose text nobody chose is the last one that should be given an indent of its own.
 */
const DataFallback: DataMessagePartComponent = ({ name }) => (
  <MachineryRow kind={name}>{`[${name}]`}</MachineryRow>
);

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
const TextPart = TranscriptText;
const ToolCallPart = TranscriptToolCall as unknown as (props: {
  toolName: string;
  toolCallId?: string;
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
  toolCallId?: unknown;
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
export function AssistantPart({ part, partIndex }: { part: unknown; partIndex?: number | undefined }): ReactNode {
  const raw = (part ?? {}) as RawPart;
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "text") return <TextPart text={typeof raw.text === "string" ? raw.text : ""} partIndex={partIndex} />;
  if (type === "tool-call") {
    return (
      <ToolCallPart
        toolName={typeof raw.toolName === "string" ? raw.toolName : UNKNOWN_TOOL_NAME}
        {...(typeof raw.toolCallId === "string" ? { toolCallId: raw.toolCallId } : {})}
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
