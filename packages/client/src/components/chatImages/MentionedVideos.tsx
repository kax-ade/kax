/**
 * The players for the videos one block of an answer names (follow-up to #1377).
 *
 * `markdown/videoMentions.ts` decides *which* files a message mentions and where their players go;
 * this draws them, under three rules that keep a mention from costing what an embed costs:
 *
 * - **Confirmed first.** Nothing is drawn for a path until the machine says the file is there, asked
 *   through `confirmFile` - the file link's own cache and in-flight probe, so the link beside it and
 *   this never stat the same file twice. A miss draws nothing and is asked again later, the way the
 *   link is, so a recording the agent finishes writing two messages on still appears.
 * - **Read when seen.** The bytes - up to 64 MiB - are read only once the player's place has been
 *   on screen, so scrolling a long history does not pull every recording it ever named.
 * - **Quiet when it fails.** A confirmed file that still cannot be read or played says so in one
 *   small line, never the tile-sized error an explicit `![]()` gets.
 */

import { useEffect, useMemo, useState } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import { chatImagePath, videoMimeType } from "../markdown/images.js";
import {
  allocateVideos,
  orderMentions,
  type ConfirmedVideo,
  type MentionedVideo,
  type VideoMentionPlan,
} from "../markdown/videoMentions.js";
import { confirmFile, MISSING_RECHECK_MS, useFileLinkHost, type FileLinkHost } from "../transcript/fileLinks.js";
import { resolveCandidates, resolveFilePath } from "../transcript/pathScope.js";
import { baseName } from "../transcript/turnImages.js";
import { FRAME } from "./ChatImages.js";
import { ChatVideo } from "./ChatVideo.js";
import type { GalleryImage } from "./source.js";

/**
 * What a machine said about one mention. Scoped by machine *and* the whole candidate list, so an
 * answer from another machine, or for a list the session's folders have since changed, is never read.
 */
function answerKey(machineId: string, video: MentionedVideo): string {
  return `${machineId}\u0001${video.candidates.join("\u0000")}`;
}

/** What the machine said about each mention: a path, `null` for "not there", or nothing yet. */
function useConfirmed(host: FileLinkHost | undefined, videos: readonly MentionedVideo[]) {
  const [answers, setAnswers] = useState<ReadonlyMap<string, string | null>>(new Map());
  const machineId = host?.machineId;
  // One string, so the effect re-runs when the *question* changes rather than on every render.
  const question = videos.map((video) => answerKey(machineId ?? "", video)).join("\u0002");
  useEffect(() => {
    if (host === undefined || videos.length === 0) return;
    let alive = true;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    // Each mention is asked and published on its own, so one slow or hypothetical path never holds
    // back a recording that is already there.
    const ask = (video: MentionedVideo): void => {
      void confirmFile(host, video.candidates).then((answer) => {
        if (!alive) return;
        // Unknown leaves what was known: a machine that could not answer is not a miss.
        if (answer !== undefined) setAnswers((previous) => new Map(previous).set(answerKey(host.machineId, video), answer));
        // Not there yet: ask again on the link's own clock, so a file written later appears.
        if (typeof answer !== "string") {
          const timer = setTimeout(() => {
            timers.delete(timer);
            ask(video);
          }, MISSING_RECHECK_MS);
          timers.add(timer);
        }
      });
    };
    for (const video of videos) ask(video);
    return () => {
      alive = false;
      for (const timer of timers) clearTimeout(timer);
    };
    // `videos` is represented by `question`.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see the line above
  }, [host, question]);
  return (video: MentionedVideo) => (machineId === undefined ? undefined : answers.get(answerKey(machineId, video)));
}

/** Whether `element` has been on screen at least once. Without an `IntersectionObserver`, at once. */
function useSeen(element: HTMLElement | null): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || element === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      // A screen's height ahead, so the player is usually ready by the time it scrolls in.
      { rootMargin: "100% 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, seen]);
  return seen;
}

function galleryVideo(host: FileLinkHost, video: ConfirmedVideo): GalleryImage {
  return {
    key: `mention:${video.absolute}`,
    name: baseName(video.absolute),
    machineName: host.machineName,
    source: { kind: "file", machineId: host.machineId, path: video.absolute, mime: videoMimeType(video.absolute) ?? "video/mp4" },
  };
}

/** The players after one top-level block. Renders nothing until there is something confirmed to play. */
export function MentionedVideos({ plan, block }: { plan: VideoMentionPlan; block: number }) {
  const t = useT();
  const host = useFileLinkHost();
  const { videos, embedded } = useMemo(() => {
    if (host === undefined) return { videos: [], embedded: new Set<string>() };
    return orderMentions(
      plan,
      (path) => resolveCandidates({ path }, host.scope),
      (src) => {
        const written = chatImagePath(src);
        return written === undefined ? undefined : resolveFilePath({ path: written }, host.scope);
      },
    );
  }, [plan, host]);
  const confirmed = useConfirmed(host, videos);
  const { shown, more } = allocateVideos(videos, embedded, confirmed, block);
  const [expanded, setExpanded] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const seen = useSeen(anchor);

  if (host === undefined || (shown.length === 0 && more.length === 0)) return null;
  const drawn = expanded ? [...shown, ...more] : shown;
  return (
    <div ref={setAnchor} data-cadre-video-mentions="" className="not-prose mt-2 flex flex-wrap items-start gap-2">
      {drawn.map((video) =>
        seen ? (
          <ChatVideo key={video.absolute} video={galleryVideo(host, video)} quiet />
        ) : (
          // The player's own box, held until it is read, so scrolling it in moves nothing.
          <span key={video.absolute} data-chat-video="pending" aria-hidden className={cn("inline-block rounded-md bg-muted", FRAME.inline)} />
        ),
      )}
      {more.length > 0 && !expanded ? (
        <button
          type="button"
          data-cadre-video-more={more.length}
          onClick={() => setExpanded(true)}
          className={cn(
            "self-center rounded-sm text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground",
            FOCUS_RING,
          )}
        >
          {t("session.images.moreVideos", { count: more.length })}
        </button>
      ) : null}
    </div>
  );
}
