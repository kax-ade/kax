/**
 * Videos an answer *names* rather than embeds (follow-up to #1377).
 *
 * `![playtest](out/playtest.mp4)` plays in place, but agents rarely write that: they say "saved to
 * out/playtest.mp4", put the path in a code span, or link it. So a chat reply that mentions a video
 * file gets the same inline player the embed gets, with four rules that make it safe to do for
 * words the agent merely wrote:
 *
 * - **Placement.** The words stay as they are - still a file link (#1399) - and the player goes
 *   **after the top-level block** that mentions it: a paragraph, a list, a quote, a table. Replacing
 *   the path mid-sentence would break the sentence; appending inside a list item would break the
 *   list.
 * - **Dedupe.** One player per file per message, at its first mention, and none at all for a file
 *   the message also embeds with `![]()` - the embed already plays it.
 * - **A cap.** {@link VIDEO_MENTION_CAP} players per message; the rest collapse into "N more
 *   videos", so a reply listing a directory of recordings does not become a wall of players.
 * - **Only what is there.** A path an agent mentions may not exist yet, or may be hypothetical, so
 *   nothing is drawn until the machine confirms the file (see `MentionedVideos.tsx`), and a miss is
 *   silent. That is the deliberate difference from an explicit embed, whose author asked for a
 *   picture and is told when there is none.
 *
 * What counts as a mention is exactly what #1399 already turned into a file link: a `cadreFilePath`
 * node, which `remarkFilePaths` makes from a bare path in prose (Windows spellings included), a
 * whole code span, or a relative markdown link. A **fenced block is never one** - `remarkFilePaths`
 * cannot reach into a `code` node, which has no children - so a path in a script is code, not a
 * reference. An `http(s)` link to a `.mp4` is not one either: the CSP admits media only from `blob:`
 * and a chat fetches nothing remote without a click, so it stays a link.
 *
 * Pure: the plugin plans from the tree alone, and {@link planVideoMentions} applies the session's
 * path resolution, so both are table-tested without a DOM.
 */

import { videoMimeType } from "./images.js";

/** The element a block's video mentions become, claimed by the component map in `Markdown.tsx`. */
export const VIDEO_MENTIONS_TAG = "cadre-video-mentions";
/** The message's whole plan, as JSON - the same on every element of one message. */
export const VIDEO_MENTIONS_PLAN = "data-cadre-video-plan";
/** Which top-level block this element follows. */
export const VIDEO_MENTIONS_BLOCK = "data-cadre-video-block";

/** Players drawn per message before the rest collapse into "N more videos". */
export const VIDEO_MENTION_CAP = 3;

/**
 * What one message mentions and embeds, before any path is resolved.
 *
 * `mentions` is in document order, each with the index of the top-level block it sits in; `embeds`
 * is every `![]()` `src` in the message, wherever it is, because an embed *after* a mention still
 * plays the file and still makes the mention's player a duplicate.
 */
export interface VideoMentionPlan {
  readonly mentions: readonly { readonly block: number; readonly path: string }[];
  readonly embeds: readonly string[];
}

/** As much of an mdast node as this plugin reads - the shape `plugins.ts` uses. */
interface MdNode {
  type: string;
  url?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, string> };
}

/**
 * The video path a `cadreFilePath`'s raw text names, or `undefined`. Injected so this file stays
 * free of the path grammar, as `plugins.ts` does with its own matcher.
 */
export type VideoPathOf = (raw: string) => string | undefined;

/** Collect a block's mentions and embeds, in order. */
function collect(node: MdNode, pathOf: VideoPathOf, mentions: string[], embeds: string[]): void {
  for (const child of node.children ?? []) {
    if (child.type === "cadreFilePath") {
      const raw = child.data?.hProperties?.["data-cadre-path"] ?? "";
      const path = pathOf(raw);
      if (path !== undefined) mentions.push(path);
      // Its children are the label - a code span, or a link's text. Nothing in there is a mention.
      continue;
    }
    if (child.type === "image" && typeof child.url === "string" && videoMimeType(child.url) !== undefined) {
      embeds.push(child.url);
      continue;
    }
    collect(child, pathOf, mentions, embeds);
  }
}

/**
 * Append a `<cadre-video-mentions>` after every top-level block that names a video. Chat only, and
 * after `remarkFilePaths` and `remarkImageRows`, whose nodes it reads.
 */
export const remarkVideoMentions =
  (pathOf: VideoPathOf) =>
  () =>
  (tree: MdNode): void => {
    const blocks = tree.children ?? [];
    const mentions: { block: number; path: string }[] = [];
    const embeds: string[] = [];
    blocks.forEach((block, index) => {
      const found: string[] = [];
      collect({ type: "root", children: [block] }, pathOf, found, embeds);
      for (const path of found) mentions.push({ block: index, path });
    });
    if (mentions.length === 0) return;
    const plan = JSON.stringify({ mentions, embeds } satisfies VideoMentionPlan);
    const out: MdNode[] = [];
    blocks.forEach((block, index) => {
      out.push(block);
      if (!mentions.some((mention) => mention.block === index)) return;
      out.push({
        type: "cadreVideoMentions",
        data: {
          hName: VIDEO_MENTIONS_TAG,
          hProperties: { [VIDEO_MENTIONS_PLAN]: plan, [VIDEO_MENTIONS_BLOCK]: String(index) },
        },
      });
    });
    tree.children = out;
  };

/** Read a plan back off its element, or `undefined` for anything that does not parse as one. */
export function parseVideoMentionPlan(raw: unknown): VideoMentionPlan | undefined {
  if (typeof raw !== "string") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const plan = value as Partial<VideoMentionPlan> | null;
  if (plan === null || typeof plan !== "object" || !Array.isArray(plan.mentions) || !Array.isArray(plan.embeds)) {
    return undefined;
  }
  const mentions = plan.mentions.filter(
    (m): m is { block: number; path: string } =>
      typeof m === "object" && m !== null && typeof m.block === "number" && typeof m.path === "string",
  );
  return { mentions, embeds: plan.embeds.filter((e): e is string => typeof e === "string") };
}


/** One distinct video a message names: where it was written, and every place it may be. */
export interface MentionedVideo {
  /** The dedupe key: the path's first resolution, which is also what an embed of it resolves to. */
  readonly key: string;
  /** The top-level block of its first mention. */
  readonly block: number;
  /** As written, for the label. */
  readonly path: string;
  /** Every absolute path it may be at, best first (`resolveCandidates`). */
  readonly candidates: readonly string[];
}

/**
 * A message's mentions, deduplicated and with its embeds taken out, in document order.
 *
 * `resolve` is the session's own resolution (`resolveCandidates`), and `resolveEmbed` the embed's
 * (`chatImagePath` then `resolveFilePath`), so a mention and an embed of one file meet at one key
 * however each was spelled: `out/x.mp4`, `./out/x.mp4` and `/srv/work/out/x.mp4` under a cwd of
 * `/srv/work` are one file. A mention that resolves nowhere is dropped - there is nothing to ask the
 * machine about.
 */
export function orderMentions(
  plan: VideoMentionPlan,
  resolve: (path: string) => readonly string[],
  resolveEmbed: (src: string) => string | undefined,
): { videos: MentionedVideo[]; embedded: ReadonlySet<string> } {
  const embedded = new Set(plan.embeds.map(resolveEmbed).filter((key): key is string => key !== undefined));
  const seen = new Set<string>();
  const videos: MentionedVideo[] = [];
  for (const mention of plan.mentions) {
    const candidates = resolve(mention.path);
    const key = candidates[0];
    if (key === undefined || embedded.has(key) || seen.has(key)) continue;
    seen.add(key);
    videos.push({ key, block: mention.block, path: mention.path, candidates });
  }
  return { videos, embedded };
}

/** A player to draw: the file the machine confirmed, and how the answer spelled it. */
export interface ConfirmedVideo {
  readonly absolute: string;
  readonly path: string;
}

/** What one block draws. */
export interface BlockVideos {
  /** Players, in document order. */
  readonly shown: readonly ConfirmedVideo[];
  /** The message's overflow, held by the block where it begins; empty everywhere else. */
  readonly more: readonly ConfirmedVideo[];
}

/**
 * The share of a message's players that falls to `block`.
 *
 * **Only confirmed files count toward the cap.** A path the machine has not confirmed - missing,
 * hypothetical, or not answered yet - takes no slot and is not "one more video", so three made-up
 * paths ahead of a real recording cannot hide it. Two spellings that the machine confirmed as the
 * same file are one player, and so is a confirmed file the message also embeds (an embed resolves
 * against the cwd only, so a mention found under a project root can still meet it here).
 */
export function allocateVideos(
  videos: readonly MentionedVideo[],
  embedded: ReadonlySet<string>,
  confirmed: (key: string) => string | null | undefined,
  block: number,
  cap = VIDEO_MENTION_CAP,
): BlockVideos {
  const seen = new Set<string>();
  const ready: { block: number; video: ConfirmedVideo }[] = [];
  for (const video of videos) {
    const absolute = confirmed(video.key);
    if (typeof absolute !== "string" || seen.has(absolute) || embedded.has(absolute)) continue;
    seen.add(absolute);
    ready.push({ block: video.block, video: { absolute, path: video.path } });
  }
  const shown = ready.slice(0, cap).filter((entry) => entry.block === block).map((entry) => entry.video);
  const overflow = ready.slice(cap);
  const more = overflow[0]?.block === block ? overflow.map((entry) => entry.video) : [];
  return { shown, more };
}
