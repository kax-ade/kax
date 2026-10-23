/**
 * Which videos a chat reply *names*, where their players go, and how many (follow-up to #1377).
 *
 * Detection is driven through the real chat renderer, so a form is "detected" exactly when the
 * renderer would detect it - not when a hand-built tree says so. The player component is stubbed to
 * print the plan it was handed; what it draws is `MentionedVideos.test.tsx`'s.
 */

import { render } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../chatImages/MentionedVideos.js", () => ({
  MentionedVideos: ({ plan, block }: { plan: unknown; block: number }) =>
    createElement("div", { "data-test-mentions": block, "data-test-plan": JSON.stringify(plan) }),
}));

import { MarkdownContent } from "./Markdown.js";
import { resolveCandidates } from "../transcript/pathScope.js";
import {
  allocateVideos,
  orderMentions,
  parseVideoMentionPlan,
  VIDEO_MENTION_CAP,
  type MentionedVideo,
  type VideoMentionPlan,
} from "./videoMentions.js";

/** The rendered message: its top-level elements, in order. */
function blocks(markdown: string): Element[] {
  const { container } = render(createElement(MarkdownContent, { text: markdown }));
  return [...container.querySelector("[data-markdown]")!.children];
}

/** The mention elements, in order: which block each follows, and the message's plan. */
function mentions(markdown: string): { after: number; plan: VideoMentionPlan }[] {
  return blocks(markdown)
    .filter((node) => node.hasAttribute("data-test-mentions"))
    .map((node) => ({
      after: Number(node.getAttribute("data-test-mentions")),
      plan: JSON.parse(node.getAttribute("data-test-plan")!) as VideoMentionPlan,
    }));
}

/** Top-level shape: the tag of each block, with the mention elements as `videos`. */
function shape(markdown: string): string[] {
  return blocks(markdown).map((node) => (node.hasAttribute("data-test-mentions") ? "videos" : node.tagName.toLowerCase()));
}

function paths(markdown: string): string[] {
  return mentions(markdown)[0]?.plan.mentions.map((m) => m.path) ?? [];
}

describe("what counts as naming a video", () => {
  it.each([
    ["a bare relative path in prose", "Saved to out/playtest.mp4.", "out/playtest.mp4"],
    ["a bare absolute path", "Wrote /srv/work/out/run.webm", "/srv/work/out/run.webm"],
    ["a path in inline code", "The recording is `out/playtest.mov`", "out/playtest.mov"],
    ["a relative markdown link", "See [the playtest](out/playtest.m4v)", "out/playtest.m4v"],
    ["a Windows path, backslashes as written", "保存到 C:\\Users\\me\\game\\.out\\run.mp4。", "C:\\Users\\me\\game\\.out\\run.mp4"],
    ["a Windows path with forward slashes", "Saved C:/work/out/demo.ogv", "C:/work/out/demo.ogv"],
    ["a path with a line suffix", "out/run.mp4:12 is the clip", "out/run.mp4"],
  ])("%s", (_name, markdown, expected) => {
    expect(paths(markdown)).toEqual([expected]);
  });

  it.each([
    ["a path inside a fenced block", "```sh\nffmpeg -i in.mov out/playtest.mp4\n```"],
    ["an indented code block", "    out/playtest.mp4"],
    ["an http link to a video", "Download [it](https://example.test/clip.mp4)"],
    ["a bare http URL to a video", "Download https://example.test/clip.mp4"],
    ["an image file", "Saved to out/chart.png"],
    ["a code span with prose in it", "`ffmpeg -o out/x.mp4`"],
    ["an extension on its own", "convert it to .mp4 first"],
  ])("not %s", (_name, markdown) => {
    expect(mentions(markdown)).toEqual([]);
  });
});

describe("where the player goes", () => {
  it("after the paragraph, keeping the words as a file link", () => {
    expect(shape("Saved to out/playtest.mp4 just now.\n\nNext paragraph.")).toEqual(["p", "videos", "p"]);
    // The sentence is untouched: the path is still a `cadre-file` inside it, words either side.
    const [sentence] = blocks("Saved to out/playtest.mp4 just now.");
    expect(sentence!.textContent).toBe("Saved to out/playtest.mp4 just now.");
  });

  it("after the whole list, never inside an item", () => {
    expect(shape("- first out/a.mp4\n- second out/b.mp4\n\nDone.")).toEqual(["ul", "videos", "p"]);
  });

  it("one element per block that names a video, all carrying the same message plan", () => {
    const found = mentions("A out/a.mp4\n\nNothing here.\n\n> B out/b.webm");
    expect(found.map((m) => m.after)).toEqual([0, 2]);
    expect(found[0]!.plan).toEqual(found[1]!.plan);
    expect(found[0]!.plan.mentions).toEqual([
      { block: 0, path: "out/a.mp4" },
      { block: 2, path: "out/b.webm" },
    ]);
  });

  it("records the message's embeds, wherever they are", () => {
    const [first] = mentions("Saved out/a.mp4\n\n![a](out/a.mp4)");
    expect(first!.plan.embeds).toEqual(["out/a.mp4"]);
  });

  it("nothing for a message that names no video", () => {
    expect(shape("Saved to out/chart.png\n\nDone.")).toEqual(["p", "p"]);
  });
});

const scope = { cwd: "/srv/work", roots: [{ kind: "project" as const, path: "/srv/repo" }] };
const resolve = (path: string) => resolveCandidates({ path }, scope);
const resolveEmbed = (src: string) => resolveCandidates({ path: src }, { cwd: scope.cwd, roots: [] })[0];

function plan(markdown: string): VideoMentionPlan {
  return mentions(markdown)[0]?.plan ?? { mentions: [], embeds: [] };
}

describe("dedupe", () => {
  it("one player per file, at its first mention, however it was spelled", () => {
    const { videos, embedded } = orderMentions(
      plan("Saved out/a.mp4.\n\nAgain `./out/a.mp4` and /srv/work/out/a.mp4\n\nAlso out/b.mp4"),
      resolve,
      resolveEmbed,
    );
    // `out/a.mp4` and `./out/a.mp4` resolve to one candidate list and fold here; the absolute
    // spelling has a different list (no project-root fallback), so it is kept until the machine
    // says where each one is.
    expect(videos.map((v) => v.path)).toEqual(["out/a.mp4", "/srv/work/out/a.mp4", "out/b.mp4"]);
    // But when they all resolve to the same path, allocate draws one player.
    const confirmed = (video: MentionedVideo) => (video.key.includes("a.mp4") ? "/srv/work/out/a.mp4" : video.key);
    expect(allocateVideos(videos, embedded, confirmed, 0).shown.map((v) => v.absolute)).toEqual(["/srv/work/out/a.mp4"]);
    expect(allocateVideos(videos, embedded, confirmed, 1).shown).toEqual([]);
    expect(allocateVideos(videos, embedded, confirmed, 2).shown.map((v) => v.absolute)).toEqual(["/srv/work/out/b.mp4"]);
  });

  it("none for a file the message also embeds, before or after the mention", () => {
    for (const markdown of ["Saved out/a.mp4\n\n![a](out/a.mp4)", "![a](./out/a.mp4)\n\nThat is out/a.mp4"]) {
      const { videos, embedded } = orderMentions(plan(markdown), resolve, resolveEmbed);
      expect(videos).toHaveLength(1);
      const confirmed = (video: MentionedVideo) => video.key;
      expect(allocateVideos(videos, embedded, confirmed, 0).shown).toEqual([]);
    }
  });

  it("two spellings the machine confirmed as one file draw one player", () => {
    const { videos, embedded } = orderMentions(plan("A /srv/repo/x.mp4\n\nB x.mp4"), resolve, resolveEmbed);
    expect(videos).toHaveLength(2);
    const confirmed = () => "/srv/repo/x.mp4";
    expect(allocateVideos(videos, embedded, confirmed, 0).shown).toHaveLength(1);
    expect(allocateVideos(videos, embedded, confirmed, 1).shown).toHaveLength(0);
  });
});

describe("the cap", () => {
  const many = Array.from({ length: 6 }, (_, i) => `- out/clip${i}.mp4`).join("\n");
  const all = (video: MentionedVideo) => video.key;

  it(`draws ${VIDEO_MENTION_CAP} and collapses the rest into one "more"`, () => {
    const { videos, embedded } = orderMentions(plan(many), resolve, resolveEmbed);
    const { shown, more } = allocateVideos(videos, embedded, all, 0);
    expect(shown.map((v) => v.path)).toEqual(["out/clip0.mp4", "out/clip1.mp4", "out/clip2.mp4"]);
    expect(more.map((v) => v.path)).toEqual(["out/clip3.mp4", "out/clip4.mp4", "out/clip5.mp4"]);
  });

  it("counts per message, across blocks, with the overflow on the block where it begins", () => {
    const { videos, embedded } = orderMentions(
      plan("A out/1.mp4 out/2.mp4\n\nB out/3.mp4 out/4.mp4\n\nC out/5.mp4"),
      resolve,
      resolveEmbed,
    );
    const at = (block: number) => allocateVideos(videos, embedded, all, block);
    expect(at(0).shown).toHaveLength(2);
    expect(at(1).shown.map((v) => v.path)).toEqual(["out/3.mp4"]);
    expect(at(1).more.map((v) => v.path)).toEqual(["out/4.mp4", "out/5.mp4"]);
    expect(at(2).shown).toEqual([]);
    expect(at(2).more).toEqual([]);
  });

  it("a path the machine has not confirmed takes no slot", () => {
    const { videos, embedded } = orderMentions(plan(many), resolve, resolveEmbed);
    const real = (video: MentionedVideo) =>
      video.key.endsWith("clip5.mp4") ? video.key : video.key.endsWith("clip0.mp4") ? undefined : null;
    const { shown, more } = allocateVideos(videos, embedded, real, 0);
    expect(shown.map((v) => v.path)).toEqual(["out/clip5.mp4"]);
    expect(more).toEqual([]);
  });
});

describe("a plan read back off the DOM", () => {
  it.each([[undefined], ["not json"], ["null"], ['{"mentions":1}']])("refuses %s", (raw) => {
    expect(parseVideoMentionPlan(raw)).toBeUndefined();
  });

  it("keeps only well-formed entries", () => {
    expect(
      parseVideoMentionPlan(JSON.stringify({ mentions: [{ block: 0, path: "a.mp4" }, { block: "x" }], embeds: [3, "b.mp4"] })),
    ).toEqual({ mentions: [{ block: 0, path: "a.mp4" }], embeds: ["b.mp4"] });
  });
});
