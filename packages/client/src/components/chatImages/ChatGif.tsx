/**
 * An animated GIF in the chat, with the controls a video has: play/pause, a seek bar, Loop, and
 * "open larger" (follow-up to #1377).
 *
 * # Decoded here, drawn on a canvas
 *
 * The frames come from `gif.ts`, this app's own decoder, rather than from WebCodecs'
 * `ImageDecoder`, which WKWebView and WebKitGTK do not ship in a stable release: see that file for
 * the reasoning and for how memory stays bounded. One canvas, one frame buffer; nothing is decoded
 * before it is shown, and nothing is decoded while the tile is scrolled out of view.
 *
 * # Always a picture, never a broken tile
 *
 * {@link useAnimatedGif} decides. Anything the player cannot do falls back to the plain animated
 * `<img>` the chat drew before: bytes it cannot index, a single-frame (static) GIF - which is just
 * an image and gets no controls - a GIF past the player's size, frame-count or decoding-work caps
 * (`playable` in `gif.ts`), a `url` source whose bytes the app does not hold, a webview that
 * refuses a 2D context, or a frame whose data does not decode at all.
 *
 * # Motion
 *
 * A GIF plays on arrival, as it always has - unless the system asks for reduced motion, when it
 * starts paused on its first frame and waits for Play.
 */

import { Maximize2, Pause, Play, Repeat } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import type { TileSize } from "./ChatImages.js";
import { GifCompositor, isGif, nextFrame, parseGif, playable, timeline, type GifIndex } from "./gif.js";
import type { LoadedImage } from "./source.js";
import { Tooltip } from "../ui/tooltip.js";

/**
 * The GIF behind a drawn image, when it is one the player should take: animated, indexable and of
 * a sane size. `undefined` means "draw the plain `<img>`".
 */
export function useAnimatedGif(image: LoadedImage | undefined): GifIndex | undefined {
  const bytes = image?.bytes;
  return useMemo(() => {
    if (bytes === undefined || !isGif(bytes)) return undefined;
    try {
      const gif = parseGif(bytes);
      return playable(gif) ? gif : undefined;
    } catch {
      return undefined;
    }
  }, [bytes]);
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Whether `element` is on screen. Without an `IntersectionObserver`, always. */
function useOnScreen(element: HTMLElement | null): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (element === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last !== undefined) setVisible(last.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return visible;
}

/** How long one slice of a seek may decode before it yields to the rest of the app. */
const SLICE_MS = 12;

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1);
}

export function GifPlayer({
  bytes,
  gif,
  label,
  size,
  onOpen,
  onContextMenu,
  fallback,
}: {
  bytes: Uint8Array;
  gif: GifIndex;
  /** What a screen reader hears for the picture: the alt text, else the file name. */
  label: string;
  size: TileSize;
  onOpen: () => void;
  onContextMenu?: React.MouseEventHandler<HTMLButtonElement>;
  /** The plain `<img>`, drawn instead when the canvas cannot be. */
  fallback: ReactNode;
}) {
  const t = useT();
  const count = gif.frames.length;
  const { starts, duration } = useMemo(() => timeline(gif.frames), [gif]);
  const compositor = useMemo(() => new GifCompositor(bytes, gif), [bytes, gif]);
  const [source, setSource] = useState(bytes);
  const [frameIndex, setFrame] = useState(0);
  const [playing, setPlaying] = useState(() => !prefersReducedMotion());
  const [loop, setLoop] = useState(gif.loops);
  const [broken, setBroken] = useState(false);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  // One ImageData per player, refilled each frame, rather than a fresh canvas-sized buffer per tick.
  const imageData = useRef<ImageData | undefined>(undefined);
  const visible = useOnScreen(canvas);
  // Reset before committing a render with the new compositor and the old playback state.
  if (source !== bytes) {
    setSource(bytes);
    setFrame(0);
    setPlaying(!prefersReducedMotion());
    setLoop(gif.loops);
    setBroken(false);
  }
  const frame = frameIndex >= 0 && frameIndex < count ? frameIndex : 0;

  // Paint the frame. Any failure - no 2D context, a decode that throws - is the plain `<img>`.
  // A seek that needs many frames decoded runs in slices, painting as it goes and yielding between
  // them, so a first jump to the end of a long GIF never holds the app still.
  useLayoutEffect(() => {
    if (broken || canvas === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const run = () => {
      try {
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2D context");
        const arrived = compositor.seek(frame, performance.now() + SLICE_MS);
        let image = imageData.current;
        if (image === undefined || image.width !== gif.width || image.height !== gif.height) {
          image = ctx.createImageData(gif.width, gif.height);
          imageData.current = image;
        }
        image.data.set(compositor.picture);
        ctx.putImageData(image, 0, 0);
        if (!arrived && !cancelled) timer = setTimeout(run, 0);
      } catch {
        if (!cancelled) setBroken(true);
      }
    };
    run();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [frame, compositor, gif, broken, canvas]);

  // Off screen, the checkpoints go: they are only a faster seek, and are rebuilt as it plays again.
  useEffect(() => {
    if (!visible) compositor.trim();
  }, [visible, compositor]);

  // The clock: one timer per frame, for that frame's own delay. Off screen, it stops.
  useEffect(() => {
    const current = gif.frames[frame];
    if (!playing || !visible || broken || current === undefined) return;
    const id = setTimeout(() => {
      const next = nextFrame(frame, count, loop);
      if (next === undefined) setPlaying(false);
      else setFrame(next);
    }, current.delayMs);
    return () => clearTimeout(id);
  }, [playing, visible, broken, frame, count, loop, gif, bytes]);

  if (broken) return <>{fallback}</>;

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    // Play at the end of a pass that does not loop starts it again, as a video's does.
    if (frame === count - 1 && !loop) setFrame(0);
    setPlaying(true);
  };
  const compact = size === "thumb";

  return (
    <span data-chat-gif={playing ? "playing" : "paused"} data-chat-gif-frame={frame} className="contents">
      <button
        type="button"
        data-chat-image-open=""
        onClick={onOpen}
        onContextMenu={onContextMenu}
        aria-label={t("session.images.open", { name: label })}
        className={cn(
          "flex max-w-full items-center justify-center outline-none",
          size !== "thumb" && "h-full",
          size === "row" && "w-full",
        )}
      >
        <canvas
          ref={setCanvas}
          width={gif.width}
          height={gif.height}
          role="img"
          aria-label={label}
          data-chat-gif-canvas=""
          className={cn(
            "block max-w-full object-contain",
            size === "thumb" ? "max-h-[calc(6rem-2px)]" : "max-h-full",
          )}
        />
      </button>
      <span
        data-chat-gif-controls=""
        className={cn(
          // Opaque, like the tile's other buttons: it sits on the picture. Kept visible while
          // paused, so a GIF that is not moving says why and offers Play without a hover.
          "@container absolute bottom-1 left-1 flex items-center gap-1 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
          compact ? "" : "right-1 rounded-md border border-border bg-background/95 p-0.5 shadow-md",
          playing ? "opacity-0" : "opacity-100",
        )}
      >
        <Tooltip label={playing ? t("session.images.pause") : t("session.images.play")}><Button
          type="button"
          variant="secondary"
          size="xs"
          onClick={togglePlay}
          aria-label={playing ? t("session.images.pause") : t("session.images.play")}
          data-chat-gif-play=""
          className={cn("w-7 shrink-0 px-0", compact && "border border-border shadow-md")}
        >
          {playing ? <Pause aria-hidden /> : <Play aria-hidden />}
        </Button></Tooltip>
        {compact ? null : (
          <>
            <input
              type="range"
              min={0}
              max={count - 1}
              step={1}
              value={frame}
              onChange={(event) => setFrame(Number(event.currentTarget.value))}
              aria-label={t("session.images.seek")}
              aria-valuetext={t("session.images.gifPosition", { frame: frame + 1, count })}
              data-chat-gif-seek=""
              className="h-7 min-w-0 flex-1 cursor-pointer accent-primary"
            />
            <span aria-hidden className="hidden shrink-0 px-0.5 text-2xs tabular-nums text-muted-foreground @[13rem]:inline">
              {seconds(starts[frame]!)}/{seconds(duration)}
            </span>
            <Tooltip label={t("session.images.loop")}><Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => setLoop((value) => !value)}
              aria-label={t("session.images.loop")}
              aria-pressed={loop}
              data-chat-gif-loop={loop ? "on" : "off"}
              className={cn(
                "w-7 shrink-0 px-0",
                loop && "bg-primary text-primary-foreground hover:bg-primary",
              )}
            >
              <Repeat aria-hidden />
            </Button></Tooltip>
            <Tooltip label={t("session.images.openLarger")}><Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={onOpen}
              aria-label={t("session.images.open", { name: label })}
              data-chat-gif-open=""
              className="w-7 shrink-0 px-0"
            >
              <Maximize2 aria-hidden />
            </Button></Tooltip>
          </>
        )}
      </span>
    </span>
  );
}
