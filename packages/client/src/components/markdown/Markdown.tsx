import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type ReactNode,
} from "react";
import Markdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { usePlatform } from "../../platform/context.js";
import { reportWorkbenchProblem } from "../../workbench/problems.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_ALWAYS, FOCUS_RING } from "../ui/focus.js";
import { Tooltip } from "../ui/tooltip.js";
import {
  FILE_PATH_ATTRIBUTE,
  FILE_PATH_TAG,
  IMAGE_ROW_TAG,
  remarkAutolinkBoundaries,
  remarkFilePaths,
  remarkHtmlAsText,
  remarkImageRows,
  remarkSoftBreaks,
  remarkWindowsBackslashes,
} from "./plugins.js";
import {
  concealsFileTarget,
  filePathSpans,
  formatFileTargetPath,
  parseFileLinkUrl,
  parseFileRef,
} from "../transcript/filePaths.js";
import { FileLink, useFileLinkHost } from "../transcript/fileLinks.js";
import { resolveFilePath } from "../transcript/pathScope.js";
import { baseName } from "../transcript/turnImages.js";
import { MediaRow, SingleImage, type MediaRowItem } from "../chatImages/ChatImages.js";
import type { GalleryImage } from "../chatImages/source.js";
import { useT } from "../../i18n/index.js";
import { ChatVideo } from "../chatImages/ChatVideo.js";
import { remarkSourceLines, sourceLineProps, type SourceLineProps } from "./lineMap.js";
import { tokenizeFence } from "./tokenize.js";
import { FenceCopy } from "./FenceCopy.js";
import { ReplyCommandActions } from "../transcript/replyCommands.js";
import {
  chatImagePath,
  chatMediaMimeType,
  classifyImage,
  fetchRemoteImage,
  keepsImageSrc,
  toDataUrl,
  videoMimeType,
  type MarkdownImageLoader,
} from "./images.js";
import type { MathPlugins } from "./math.js";
import {
  parseVideoMentionPlan,
  remarkVideoMentions,
  VIDEO_MENTIONS_BLOCK,
  VIDEO_MENTIONS_PLAN,
  VIDEO_MENTIONS_TAG,
} from "./videoMentions.js";
import { MentionedVideos } from "../chatImages/MentionedVideos.js";
import { ChatLinkPreview } from "./ChatLinkPreview.js";

/**
 * The video a file link names, as `videoMentions.ts` asks: the path without its `:42` suffix, when
 * its extension is one a chat plays.
 */
function mentionedVideoPath(raw: string): string | undefined {
  const ref = parseFileRef(raw);
  return ref !== undefined && videoMimeType(ref.path) !== undefined ? ref.path : undefined;
}

/**
 * The markdown renderer. **One renderer, two surfaces**: chat turns and the `.md` editor tab.
 *
 * VS Code's own markdown preview is not used and cannot be: it is a *webview*, which needs the
 * extension host the workbench spec defers as unresolved under Tauri's custom protocol. Building
 * both surfaces on this one instead sidesteps that entirely and has the better property anyway -
 * a fenced block looks the same in a transcript and in a file.
 *
 * ## Safety, which is most of this file
 *
 * Everything here renders **model output**. Two rules follow, and neither is negotiable:
 *
 * 1. **No raw HTML.** `react-markdown` ignores embedded HTML unless `rehype-raw` is added.
 *    It is not added, and must not be - see the long note over `remarkHtmlAsText`, which
 *    converts HTML to literal text so that refusing to render it is *visible* rather than silent.
 * 2. **A link may not navigate the webview.** The app is the document; letting a markdown link
 *    replace it with a web page destroys the user's session, their open tabs and their scroll
 *    position, with no back button in a Tauri window. Every anchor is intercepted (see `Link`).
 *
 * Images follow from the same rule and are the one place the two surfaces genuinely differ - see
 * `images.ts` for why a `.md` file the user opened may draw its own diagrams while a transcript
 * may not read anything from disk.
 *
 * ## The two things that arrive late
 *
 * Fenced-code colours (`tokenize.ts`) and KaTeX (`math.ts`) are both **asynchronous and
 * optional**, and the renderer is written so that neither can hold up or damage the text:
 *
 * - A fence renders as plain source immediately and repaints when - if - its grammar tokenizes.
 *   Each result carries the block's own content, so a tokenization that lands after the document
 *   changed is dropped instead of painting the previous version's code over the current text.
 * - Math loads only when the source contains a `$`, so a document without maths never fetches
 *   KaTeX, its stylesheet or its fonts.
 *
 * ## Styling
 *
 * Explicit, because there is no `@tailwindcss/typography` here. Two more constraints shape it:
 *
 * - **Colours are solid tokens only.** Originally forced: the theme tokens are bare `var(--x)`, so
 *   `bg-muted/30` emitted no rule at all (the trap documented in `transcript/parts.tsx`, fixed in
 *   `tailwind.config.js`, which emits `color-mix()` for a modifier now). Still chosen, because the
 *   runtime themes collapse `--muted`/`--accent`/`--card`/`--secondary` onto one surface value, so
 *   only `background`, `surface`, `border` and `primary` are genuinely distinct.
 * - **The chat bubble sets `whitespace-pre-wrap`,** which markdown must undo. `hast-util-to-jsx-
 *   runtime` keeps the newline text nodes *between* block elements, and under `pre-wrap` each one
 *   paints as an extra blank line - so the root resets to `whitespace-normal` and `<pre>` opts
 *   back in for itself.
 */

/**
 * `compact` is a chat bubble - a heading has to stay inside a conversation and not shout.
 * `document` is a `.md` file getting the full page treatment.
 */
export type MarkdownVariant = "compact" | "document";

/** http(s), mail and phone. Everything else is inert - see `Link`. */
const OPENABLE = /^(?:https?:|mailto:|tel:)/i;

/**
 * The text of a node, flattened. `children` is whatever mdast produced for the label, which for a
 * link is usually one string but may be an element tree (`[**https://x**](y)`).
 *
 * An element with no children falls back to its `alt`, which is how an *image* label is read:
 * `[![https://trusted.example](logo.png)](https://attacker.test)` puts the claim in the alt text,
 * and `Image` paints that alt on screen (`[image: ...]`), so it is label text like any other.
 */
function flatten(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatten).join("");
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode; alt?: unknown };
    return flatten(props.children) || (typeof props.alt === "string" ? props.alt : "");
  }
  return "";
}

/**
 * A destination, reduced to what a reader would compare.
 *
 * `key` is the whole comparison: **scheme and** host for the web (an `https:` label over an
 * `http:` target is a downgrade the reader did not agree to), and the whole normalised target for
 * `mailto:`/`tel:`, where there is no host and two addresses differ by their path *and query* -
 * `mailto:ops@trusted.test?bcc=attacker.test` is not the address it appears to be.
 */
interface Destination {
  /** Set for http(s) only; the short form to show a reader. */
  host?: string;
  key: string;
  /** The label carries credentials - see `concealedDestination`. */
  userinfo?: boolean;
}

/**
 * Characters that are invisible on screen but not to a URL parser.
 *
 * Without this `https://trusted.exa<ZWSP>mple` reads as the trusted URL, fails `new URL`, and so
 * claims no destination at all - which is a way to have a label that looks like a URL and is not
 * checked against one. They are removed for the *comparison* only; the href handed to
 * `openExternal` is untouched.
 */
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g;

/**
 * What destination this string *claims*, or undefined if it claims none.
 *
 * The accepted shapes are exactly GFM's autolink literals - a scheme, a `www.` prefix, or a
 * dotted host followed by a path - and that boundary is deliberate. A bare `forward.ts` is
 * indistinguishable from a hostname by shape, and agents label links with filenames constantly,
 * so treating every dotted word as a destination would annotate half the links in a transcript.
 * The cost is stated rather than hidden: a label of `docs.example.com`, with no scheme, no `www.`
 * and no path, is not read as a destination and so is not checked.
 */
function destinationOf(raw: string): Destination | undefined {
  const value = raw.trim().replace(INVISIBLE, "");
  if (!value || /\s/.test(value)) return undefined;
  const web = (url: URL): Destination => ({
    host: url.host.toLowerCase(),
    key: `${url.protocol}//${url.host.toLowerCase()}`,
    userinfo: Boolean(url.username || url.password),
  });
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return undefined;
    }
    if (url.protocol === "http:" || url.protocol === "https:") return web(url);
    return { key: `${url.protocol}${url.pathname}${url.search}`.toLowerCase() };
  }
  if (!/^(?:www\.[^/]|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/)/i.test(value)) return undefined;
  try {
    return web(new URL(`https://${value}`));
  } catch {
    return undefined;
  }
}

/**
 * The destination a link **actually** has, when its own label claims a different one.
 *
 * `[https://trusted.example](https://attacker.example)` is a phishing primitive, and the scheme
 * allowlist above does nothing about it: the target is a perfectly ordinary `https:` URL, so it
 * opens, and what the reader agreed to is the label. This app renders output from an agent that
 * may be compromised or merely wrong, so the label is not evidence of anything.
 *
 * The answer is to **show the real destination beside the label** rather than to make the link
 * inert, and the reason is the inert form's own failure mode: an inert link leaves the *false*
 * URL as the only text on screen and the true one only in a tooltip, so a reader who copies what
 * they see copies the lie. Annotating removes the false claim while leaving a link that is merely
 * oddly authored - a redirect wrapper, a canonical URL used as a label - still reachable. The
 * window is protected either way; that is `Link`'s other half, and it is not weakened here.
 *
 * What is shown is the shortest thing that answers "where does this actually go": the host, or
 * the full `scheme://host` when the hosts agree and only the scheme does not (naming the host
 * again would explain nothing about an `https:` label over an `http:` target).
 */
function concealedDestination(label: string, target: string): string | undefined {
  const shown = destinationOf(label);
  if (!shown) return undefined;
  const real = destinationOf(target);
  if (!real) return target;
  // Credentials in the *label* are their own lie: `https://trusted.example@attacker.test` reads
  // as the trusted host to anyone who does not parse URLs for a living, and it agrees with an
  // attacker-hosted href by every other measure, so the real host is always worth stating.
  if (shown.userinfo) return real.host ?? real.key;
  if (shown.key === real.key) return undefined;
  return shown.host && shown.host === real.host ? real.key : (real.host ?? real.key);
}

/**
 * A link, opened in the user's browser rather than in this window.
 *
 * `preventDefault` on both `click` and `auxclick`: a plain click, a ctrl/cmd-click and a
 * middle-click are three different events, and only cancelling the first would leave two ways to
 * navigate the webview away.
 *
 * A target this app cannot open - a relative path, an anchor, `javascript:`, `data:` - renders as
 * plain underlined text carrying the raw target in its tooltip. Not as a dead `<a href>`: an href
 * in the DOM is one bypassed handler away from being followed, and `defaultUrlTransform` (which
 * `react-markdown` applies before this component ever sees the value) is a second filter rather
 * than a reason to skip the first.
 *
 * A link whose *label* names a different destination than its href carries that destination
 * visibly - see `concealedDestination`. Only on this branch: an inert link opens nothing, so
 * there is no destination being concealed, and annotating every relative link labelled with a URL
 * would be noise about a target that cannot be reached.
 *
 * `usePlatform()` has a module default, so this works in `ReadOnlyTranscript`, which the archive
 * reader mounts with no `AppProvider` above it.
 */
function Link({ href, children, className }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const platform = usePlatform();
  const target = (href ?? "").trim();
  if (!OPENABLE.test(target)) {
    return (
      <Tooltip label={target || undefined}>
        <span className={className} data-markdown-link="inert">
          {children}
        </span>
      </Tooltip>
    );
  }
  const open = (event: { preventDefault(): void }) => {
    event.preventDefault();
    // Reported, not dropped: in a packaged window the browser hop can fail with nothing on screen
    // (#47), and a link that does nothing silently is indistinguishable from one that worked.
    void Promise.resolve(platform.openExternal(target)).catch((error: unknown) => {
      reportWorkbenchProblem(`Could not open ${target}`, error);
    });
  };
  const concealed = concealedDestination(flatten(children), target);
  const anchor = (
    <a
      href={target}
      // Never navigated, but if a future change ever lets one through, it must not carry a
      // referrer or an opener handle back into the app.
      rel="noreferrer noopener"
      /**
       * The one way to follow an `href` that no click handler sees: dragging the anchor and
       * dropping it back onto the window, which Chromium treats as a navigation request for the
       * dragged URL and which fires no click or auxclick at all. Anchors are draggable by default,
       * so this has to be turned off rather than merely handled.
       */
      draggable={false}
      className={cn(className, FOCUS_RING)}
      data-markdown-link="external"
      data-markdown-link-conceals={concealed}
      onClick={open}
      onAuxClick={open}
    >
      {children}
      {concealed ? (
        // Inside the anchor, so it cannot be separated from the label it corrects by a line wrap
        // or by a stylesheet that only knows about `a`.
        <span data-markdown-link-destination="" className="ml-1 font-mono text-[0.85em]">
          {`(${concealed})`}
        </span>
      ) : null}
    </a>
  );
  return concealed ? <Tooltip label={target}>{anchor}</Tooltip> : <ChatLinkPreview href={target}>{anchor}</ChatLinkPreview>;
}

/**
 * What the surrounding document lets an image do.
 *
 * A context rather than props threaded through `components`: the component map is a per-variant
 * constant (rebuilding it per render would re-mount every element in the document on every
 * keystroke), so the per-*instance* facts have to arrive another way.
 */
interface MarkdownDocument {
  /** The document's own URI. A relative image `src` is resolved against it; see `images.ts`. */
  baseUri?: string;
  /** Reads a resolved local URI. Absent means this surface reads nothing from disk. */
  loadImage?: MarkdownImageLoader;
}

/**
 * The inline `code` chip (#1025), one recipe for both variants.
 *
 * - **Fill: `muted`**, the token the design system names for chips, and the fence's too (see
 *   `CODE_SURFACE`). It used to be `background` in a chat, which is the page itself - an agent
 *   turn no longer sits in a bubble, so the chip vanished there, and inside the reader's
 *   `bg-primary` bubble it became a solid white (or black) box. In that bubble the chip is instead an inset hairline of the bubble's own ink,
 *   in the bubble's own text colour, over the bubble's fill. A *fill* cannot work there: the ink
 *   is light in every theme and `--primary` is only just AA against it (about 4.6:1 in the
 *   default theme), so any lightening wash drops the chip's text below 4.5:1 - a 15% wash measured
 *   3.5:1. The ring is a box-shadow, so it adds nothing to the line box either.
 *   `:not(pre) >` keeps that ring off a fence's `<code>` - see `pre` below.
 * - **Size relative, weight inherited.** `0.9em` of whatever it sits in - body, heading, table
 *   cell - and the context's weight rather than prose's `600`, so a chip is bold in a heading and
 *   regular in a sentence, like the words around it.
 * - **On the baseline, without moving the line.** `align-baseline` explicitly, horizontal padding
 *   only (vertical padding on an inline box paints past it and can collide with the line above),
 *   and `leading-none` so a monospace face with taller metrics cannot make its line box taller than
 *   its neighbours'. The strut of the surrounding text still sets the line height.
 */
/** The fill every piece of code sits on - the inline chip and a fenced block alike (#1025). */
const CODE_SURFACE = "bg-muted";

const INLINE_CODE = [
  `rounded ${CODE_SURFACE} px-[0.3em] py-0 align-baseline font-mono text-[0.9em] leading-none text-foreground`,
  "[font-weight:inherit]",
  "[.bg-primary_:not(pre)>&]:bg-transparent [.bg-primary_:not(pre)>&]:text-inherit",
  "[.bg-primary_:not(pre)>&]:ring-1 [.bg-primary_:not(pre)>&]:ring-inset [.bg-primary_:not(pre)>&]:ring-primary-foreground/40",
].join(" ");

const DocumentContext = createContext<MarkdownDocument>({});

/** The chip that stands in for an image that is not (yet) painted. */
function ImagePlaceholder({
  label,
  src,
  action,
  onActivate,
}: {
  label: string;
  src?: string;
  action?: string;
  onActivate?: () => void;
}) {
  // `bg-accent`, not `bg-background`: this box is the *substitute* for an image, so it has to read
  // as an object in the prose. A document renders on `background`, where the old fill was the page
  // itself and only the border made the placeholder a box; the wash steps in from a page and from
  // a chat bubble alike.
  const className =
    // Opaque, not the wash: inside the reader's own `bg-primary` bubble a translucent fill let the
    // primary through, and muted ink on that was the one unreadable label in the transcript.
    "rounded bg-muted px-1 font-mono text-xs text-foreground";
  const body = (
    <>
      {`[image: ${label}]`}
      {action ? (
        <span data-markdown-image-action="" className="ml-1 underline underline-offset-2">
          {action}
        </span>
      ) : null}
    </>
  );
  if (!onActivate) {
    return (
      <Tooltip label={src}>
        <span className={className} data-markdown-image="">
          {body}
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={src}>
      <button
        type="button"
        className={cn(className, "hover:text-foreground", FOCUS_RING_ALWAYS)}
        data-markdown-image=""
        onClick={onActivate}
      >
        {body}
      </button>
    </Tooltip>
  );
}

/**
 * An image: described by default, drawn when it is one this surface is allowed to draw.
 *
 * Three outcomes, and the interesting property is that **none of them ever put a non-`data:` URL
 * in a `src` attribute**. The shipped CSP is `img-src 'self' data:`, so a remote `src` would be
 * refused by the browser and would fail `e2e/csp.spec.ts`, which asserts zero violations; bytes
 * therefore arrive through a loader or through `fetch` and are painted from a `data:` URL.
 *
 * 1. **Local**, on a surface with a document URI and a loader: read and drawn. `images.ts` says
 *    which surfaces those are and why the containment check is the daemon's, not ours.
 * 2. **Remote**: never fetched on load. The chip becomes a button naming the host it would talk
 *    to, so the click is informed rather than merely explicit.
 * 3. **Anything else** - `data:`, `blob:`, `javascript:`, `file:`, a relative path in a chat turn:
 *    described and inert, exactly as every image was before this existed.
 *
 * A failure at any point falls back to the chip with the reason in its tooltip. A broken-image
 * glyph would say less than the alt text it replaced.
 */
function Image({
  alt,
  src,
  title,
  allowLocal,
}: {
  alt?: string;
  src?: unknown;
  title?: string;
  allowLocal: boolean;
}) {
  const label = alt || title || "image";
  const raw = typeof src === "string" ? src : "";
  const { baseUri, loadImage } = useContext(DocumentContext);
  const target = classifyImage(raw, allowLocal && loadImage ? baseUri : undefined);
  const [painted, setPainted] = useState<{ key: string; url: string } | null>(null);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /**
   * The URL the reader consented to, **not** a boolean.
   *
   * `react-markdown` reconciles an image at the same tree position into this same instance, so a
   * document that repaints with a different `src` - a streamed turn, an edited file - would
   * inherit a `true` and fetch the *new* host with no click. Consent is to one destination.
   */
  const [consented, setConsented] = useState<string | undefined>(undefined);

  // Keyed on the resolved target, so a document that changes underneath the pane cannot leave the
  // previous file's bytes on screen - the same staleness rule the fences follow. `target` itself is
  // rebuilt every render, so the effects below depend on these primitives instead.
  const key = target.kind === "local" ? target.uri : target.kind === "remote" ? target.url : "";
  const mime = target.kind === "local" ? target.mime : "";

  useEffect(() => {
    if (!mime || !loadImage) return;
    let live = true;
    setFailure(undefined);
    setLoading(true);
    void loadImage(key)
      .then((bytes) => {
        if (live) {
          setLoading(false);
          setPainted({ key, url: toDataUrl(bytes, mime) });
        }
      })
      .catch((err: unknown) => {
        if (live) {
          setLoading(false);
          setFailure(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      live = false;
    };
  }, [key, mime, loadImage, attempt]);

  // Only ever the URL the click named. A `src` that changed since is a different destination and
  // needs its own click.
  const fetching = target.kind === "remote" && consented === key ? key : "";

  useEffect(() => {
    if (!fetching) return;
    let live = true;
    // A request nobody is waiting for is still a request. Suppressing its result is not the same
    // as stopping it: an abandoned image would otherwise go on downloading after the document
    // repainted or the pane closed.
    const controller = new AbortController();
    setFailure(undefined);
    setLoading(true);
    void fetchRemoteImage(fetching, controller.signal)
      .then((url) => {
        if (live) {
          setLoading(false);
          setPainted({ key: fetching, url });
        }
      })
      .catch((err: unknown) => {
        if (live) {
          setLoading(false);
          setFailure(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      live = false;
      controller.abort();
    };
  }, [fetching, attempt]);

  if (painted && painted.key === key) {
    return (
      <img
        src={painted.url}
        alt={label}
        data-markdown-image="painted"
        data-markdown-image-source={target.kind}
        className="my-2 max-w-full rounded"
      />
    );
  }
  const reason = failure ? `${raw} - ${failure}` : raw;
  if (target.kind === "remote" && consented !== key) {
    return (
      <ImagePlaceholder
        label={label}
        src={reason}
        action={`load from ${hostOf(target.url)}`}
        onActivate={() => setConsented(key)}
      />
    );
  }
  const canRetry = (target.kind === "local" && Boolean(loadImage)) || (target.kind === "remote" && consented === key);
  if (failure && canRetry) {
    return (
      <ImagePlaceholder
        label={label}
        src={reason || undefined}
        action="unavailable · retry"
        onActivate={() => {
          setFailure(undefined);
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
  return (
    <ImagePlaceholder
      label={label}
      src={reason || undefined}
      action={loading ? "loading…" : failure ? "unavailable" : undefined}
    />
  );
}

/**
 * An image — or a video — in a chat turn.
 *
 * A machine path (`![](out/chart.png)`, `![](/tmp/a.png)`, `![](C:\\x.png)`) is drawn as a tile
 * read from the **session's machine** through the daemon, resolved against the session's cwd —
 * `images.ts` says why that is safe without a click. Everything else — a remote URL, anything
 * inert — is {@link Image}'s, with the click-to-load rule for remote hosts unchanged. So is a path
 * with no session behind it (an archive read in the page), which has nowhere to be read from.
 */
function ChatMarkdownImage({ alt, src, title }: { alt?: string; src?: unknown; title?: string }) {
  const media = useChatMediaResolver()(alt, src);
  if (media === undefined) return <Image alt={alt} src={src} title={title} allowLocal={false} />;
  // A video plays in place (#1377); everything else on this path is an image, a GIF included.
  // Keyed on the path, so a destination that changes under the same position is a new tile with
  // its own loop and retry state rather than the previous file's.
  return media.video ? <ChatVideo key={media.path} video={media.item} /> : <SingleImage image={media.item} />;
}

/** What a chat image `src` reads as: a file on the session's machine, or `undefined` for {@link Image}. */
interface ChatMedia {
  item: GalleryImage;
  path: string;
  video: boolean;
}

/** The resolver behind {@link ChatMarkdownImage} and {@link ChatImageRow}, so both read a path alike. */
function useChatMediaResolver(): (alt: string | undefined, src: unknown) => ChatMedia | undefined {
  const host = useFileLinkHost();
  return (alt, src) => {
    const raw = typeof src === "string" ? src : "";
    const written = chatImagePath(raw);
    const path = written === undefined || host === undefined ? undefined : resolveFilePath({ path: written }, host.scope);
    const mime = path === undefined ? undefined : chatMediaMimeType(path);
    if (host === undefined || path === undefined || mime === undefined) return undefined;
    return {
      path,
      video: videoMimeType(path) !== undefined,
      item: {
        key: `md:${path}`,
        name: baseName(path),
        ...(alt ? { alt } : {}),
        machineName: host.machineName,
        source: { kind: "file" as const, machineId: host.machineId, path, mime },
      },
    };
  };
}

/** The slice of a hast element {@link ChatImageRow} reads: an `<img>` and its attributes. */
interface HastChild {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
}

/**
 * Consecutive images in an answer, side by side (#1381) — the element `remarkImageRows` makes.
 *
 * Reads its images from the hast node rather than rendering its children, because the row's one
 * lightbox has to know every image in it, in order, before any tile draws. Each `src` is resolved
 * exactly as {@link ChatMarkdownImage} resolves a lone one: a file on the session's machine is a
 * tile the lightbox walks, a video keeps its own player, and anything else is {@link Image}'s.
 */
function ChatImageRow({ node, children }: { node?: { children?: HastChild[] }; children?: ReactNode }) {
  const t = useT();
  const resolve = useChatMediaResolver();
  const images = (node?.children ?? []).filter((child) => child.type === "element" && child.tagName === "img");
  if (images.length === 0) return <div className="mt-2 flex flex-wrap gap-2">{children}</div>;
  const items = images.map((image, index): MediaRowItem => {
    const props = image.properties ?? {};
    const alt = typeof props.alt === "string" ? props.alt : undefined;
    const title = typeof props.title === "string" ? props.title : undefined;
    const media = resolve(alt, props.src);
    if (media !== undefined && !media.video) return { kind: "image", image: media.item };
    return {
      kind: "other",
      key: `${index}`,
      node:
        media !== undefined ? (
          <ChatVideo key={media.path} video={media.item} size="row" />
        ) : (
          <Image alt={alt} src={props.src} title={title} allowLocal={false} />
        ),
    };
  });
  return <MediaRow items={items} label={t("session.images.rowLabel")} className="not-prose mt-2" />;
}

/**
 * react-markdown's sanitiser, with one exception: an image `src` that is a machine path survives it.
 * See `keepsImageSrc` — without this a Windows path is emptied before any component sees it.
 */
const urlTransform: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && keepsImageSrc(url) ? url : defaultUrlTransform(url);

/** The host a click would talk to, so consent to a fetch is consent to a named destination. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Whether the element behind `ref` is wider than its box, kept current as either changes size. */
function useOverflowing(enabled: boolean) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [value, setValue] = useState(false);
  useEffect(() => {
    if (!enabled || !node || typeof ResizeObserver === "undefined") return;
    const measure = () => setValue(node.scrollWidth > node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // The content can grow without the box changing size - the tokenized repaint, for one.
    const mutations = new MutationObserver(measure);
    mutations.observe(node, { childList: true, subtree: true, characterData: true });
    // ...or without either changing: a webfont landing re-measures every glyph in a fixed box.
    const fonts = typeof document === "undefined" ? undefined : document.fonts;
    fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer.disconnect();
      mutations.disconnect();
      fonts?.removeEventListener("loadingdone", measure);
    };
  }, [enabled, node]);
  return { ref: setNode, value: enabled && value };
}

/**
 * A fenced block, coloured by VS Code's tokenizer when one is available.
 *
 * The block paints as plain source first and repaints if tokenization succeeds, which is the
 * ordering that matters: highlighting is decoration, and a reader must never wait on a grammar
 * load to see their code.
 *
 * **Stale results are dropped by comparing content, not by trusting the cleanup.** Tokenization is
 * async and this component is reused across renders - `react-markdown` reconciles a fence at the
 * same tree position into the same instance - so an in-flight tokenization of the *previous* text
 * can resolve after the pane has repainted with an edit. The effect's `live` flag closes that in
 * the ordinary case; the check at render is what makes it true regardless of how React batched the
 * updates, and it is the one an edited document depends on.
 *
 * `dangerouslySetInnerHTML` is used, and is the reason `tokenize.ts` validates the tokenizer's
 * output against a shape before returning it. Read that file's header before changing this.
 */
function Fence({ children, className, scrolls = false }: { children?: ReactNode; className: string; scrolls?: boolean }) {
  const source = fenceSource(children);
  const code = source?.code ?? "";
  const language = source?.language ?? "";
  /**
   * The fence's line stamp lives on the inner `<code>` (see `lineMap.ts`), and the tokenized branch
   * below *replaces* that element - so the attributes have to be re-applied here or a fence would
   * drop out of the scroll map the moment its grammar loaded. Which is precisely the kind of defect
   * that only shows up after the first repaint.
   */
  const stamp = source?.stamp ?? {};
  const overflowing = useOverflowing(scrolls);
  const [tokens, setTokens] = useState<{ code: string; language: string; html: string } | null>(null);

  useEffect(() => {
    if (!source) return;
    let live = true;
    void tokenizeFence(code, language).then((html) => {
      if (live && html !== null) setTokens({ code, language, html });
    });
    return () => {
      live = false;
    };
    // `source` is rebuilt every render; its two fields are the whole input to the tokenizer.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see the line above
  }, [code, language, source !== null]);

  const html = tokens && tokens.code === code && tokens.language === language ? tokens.html : null;
  return (
    <div className="m-2 min-w-0 max-w-full rounded-md bg-muted p-2 [&>pre]:m-0">
      {source ? <FenceCopy code={code} language={language} /> : null}
      <pre
        ref={overflowing.ref}
        className={className}
        // A block that scrolls sideways has to be reachable without a pointer: Tab to it, then the
        // arrow keys scroll it. Only while it actually overflows, so a short fence adds no tab stop.
        // WKWebView (the macOS shell) does not make scrollers focusable on its own.
        tabIndex={overflowing.value ? 0 : undefined}
        data-markdown-fence={html ? "tokenized" : "plain"}
        data-markdown-fence-language={language || undefined}
      >
        {html === null ? children : <code {...stamp} dangerouslySetInnerHTML={{ __html: html }} />}
      </pre>
      {source ? <ReplyCommandActions code={code} language={language} line={source.replyLine} /> : null}
    </div>
  );
}

/**
 * The `(code, language)` pair inside a `<pre>`, or `null` when the shape is not a fence.
 *
 * `remark-rehype` renders a fence as `<pre><code class="language-ts">`, and the trailing newline
 * every code node carries is dropped: the tokenizer would otherwise emit a final empty line, so a
 * highlighted block would be one line taller than the plain one it replaces.
 */
function fenceSource(
  children: ReactNode,
): { code: string; language: string; stamp: SourceLineProps; replyLine?: number } | null {
  const child = Array.isArray(children) ? children.find((node) => isValidElement(node)) : children;
  if (!isValidElement(child)) return null;
  const props = child.props as { className?: unknown; children?: ReactNode; "data-reply-line"?: number };
  const className = typeof props.className === "string" ? props.className : "";
  return {
    code: flatten(props.children).replace(/\n$/, ""),
    language: /(?:^|\s)language-(\S+)/.exec(className)?.[1] ?? "",
    stamp: sourceLineProps(props),
    ...(props["data-reply-line"] === undefined ? {} : { replyLine: props["data-reply-line"] }),
  };
}

/**
 * Block spacing lives on the blocks themselves rather than in a `space-y-*` on the root: both set
 * `margin-top`, and which one wins would come down to Tailwind's class ordering.
 */
function componentsFor(variant: MarkdownVariant): Components {
  const compact = variant === "compact";
  /**
   * Six levels have to be told apart inside a chat bubble that is `text-sm` to begin with, and
   * three type sizes is all the room there is before a heading starts shouting across the
   * conversation. So the compact ladder spends *weight* where it runs out of size - `bold` vs
   * `semibold` vs `medium` - which keeps h2 and h3 distinguishable at the same 14px.
   */
  const headingClass = (size: string, weight = "font-semibold") =>
    cn(compact ? "mt-3" : "mt-5", "mb-1", weight, size);
  /**
   * A chat heading is **demoted two levels**; a document's are left alone.
   *
   * `#` is the most common thing a model puts at the top of a turn, and six of them in a thread
   * are six `<h1>`s competing with the app's own - a screen reader's heading list becomes a list
   * of turns rather than a map of the page, and every turn claims to be the document title. A
   * transcript is a region *inside* the app, so its headings start at `h3` and clamp at `h6`.
   *
   * A `.md` tab is the opposite case: that document's `#` really is its title, and demoting it
   * would throw away the outline the file was written to have.
   *
   * Only the tag moves. The class ladder is still keyed on the level the author wrote, so the
   * visual hierarchy is untouched and this is an accessibility change with no rendering change.
   */
  const heading = (level: 1 | 2 | 3 | 4 | 5 | 6, size: string, weight?: string) => {
    const Tag = `h${compact ? Math.min(6, level + 2) : level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
    const className = headingClass(size, weight);
    return (props: { children?: ReactNode }) => {
      const { className: stampClass, ...stamp } = sourceLineProps(props);
      return (
        <Tag className={cn(className, stampClass)} {...stamp}>
          {props.children}
        </Tag>
      );
    };
  };
  return {
    h1: heading(1, compact ? "text-base" : "text-xl", "font-bold"),
    h2: heading(2, compact ? "text-base" : "text-lg"),
    h3: heading(3, "text-sm", compact ? "font-bold" : "font-semibold"),
    h4: heading(4, "text-sm"),
    h5: heading(5, "text-sm", "font-medium"),
    // Muted on a page; the bubble's own ink inside the reader's `bg-primary` bubble, where muted
    // grey on the primary fill was unreadable.
    h6: heading(6, cn("text-sm", "text-muted-foreground [.bg-primary_&]:text-inherit"), "font-medium"),
    p: (props) => {
      const { className, ...stamp } = sourceLineProps(props);
      return (
        <p className={cn("mt-2", className)} {...stamp}>
          {props.children}
        </p>
      );
    },
    // `ul`/`ol` carry no stamp: a list container's box coincides with its first item's, and two
    // entries at one position is what breaks the binary search. See `lineMap.ts`.
    ul: ({ children }) => <ul className="mt-2 list-disc space-y-1 pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="mt-2 list-decimal space-y-1 pl-5">{children}</ol>,
    // A "loose" list wraps each item's text in its own paragraph, which would inherit `p`'s
    // top margin and double every gap. The first paragraph in an item is therefore flattened.
    li: (props) => {
      const { className, ...stamp } = sourceLineProps(props);
      return (
        <li className={cn("[&>p]:mt-0 [&>p~p]:mt-2", className)} {...stamp}>
          {props.children}
        </li>
      );
    },
    blockquote: (props) => {
      const { className, ...stamp } = sourceLineProps(props);
      return (
        <blockquote
          // **The bar is back, and the fill is gone.** This carried a `bg-accent` wash because the
          // quote bar had been removed with every other border in the "a surface, not a ring" pass,
          // and a quote with no bar and no fill is not marked as a quote at all. Typography draws
          // the bar again, from `--tw-prose-quote-borders`; keeping the wash as well left the block
          // reading as a code fence, which is the one thing it must not be confused with.
          className={className}
          {...stamp}
        >
          {props.children}
        </blockquote>
      );
    },
    hr: (props) => {
      const { className, ...stamp } = sourceLineProps(props);
      // `border-0` then a 1px fill: an `<hr>` is *content* - the author asked for a break - so it
      // still draws, but as a wash bar rather than a border, which is the one rule the rest of the
      // app no longer paints. Preflight gives `hr` a `border-top-width`, so the reset is required.
      return <hr className={cn("my-3 h-px border-0 bg-accent", className)} {...stamp} />;
    },
    /**
     * The anchor's *colour* is set here rather than in `Link`, because it depends on what is
     * behind it. In a chat the reader's own bubble is filled with `primary`, where `text-primary-ink`
     * is invisible - so a compact link inherits the bubble's own colour and is marked by its
     * underline alone. A document always sits on `background`, where `primary-ink` is legible and
     * reads as a link at a glance.
     */
    a: (props) => (
      <Link {...props} className={cn("underline underline-offset-2", compact ? "text-inherit" : "text-primary-ink")} />
    ),
    // Only a document may read from disk - see `images.ts`. The flag is baked in here rather than
    // read from context so that the asymmetry between the two surfaces is a property of the
    // component map, not of whatever a caller happened to provide.
    //
    // A chat's own images are the exception, and a narrow one: a machine path with an image
    // extension, read through the daemon under the viewer's role. See `ChatMarkdownImage`.
    img: (props) => (compact ? <ChatMarkdownImage {...props} /> : <Image {...props} allowLocal />),
    // A run of images in an answer, put side by side by `remarkImageRows` (chat only).
    [IMAGE_ROW_TAG]: (props: { node?: { children?: HastChild[] }; children?: ReactNode }) => <ChatImageRow {...props} />,
    // The players for videos a block names without embedding, put after it by `remarkVideoMentions`
    // (chat only). An element whose plan does not parse draws nothing rather than taking the turn down.
    [VIDEO_MENTIONS_TAG]: (props: Record<string, unknown>) => {
      const plan = parseVideoMentionPlan(props[VIDEO_MENTIONS_PLAN]);
      const block = Number(props[VIDEO_MENTIONS_BLOCK]);
      return plan === undefined || !Number.isInteger(block) ? null : <MentionedVideos plan={plan} block={block} />;
    },
    strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
    em: ({ children }) => <em className="italic">{children}</em>,
    del: ({ children }) => <del className="line-through">{children}</del>,
    /**
     * `pre` and `code`, and why the block case is handled in CSS.
     *
     * `react-markdown` 9 dropped the `inline` prop, so a `code` component cannot tell an inline
     * span from the `<code>` inside a fence - and sniffing the `language-*` class misses every
     * fence written without a language, which is most of them. So `code` always paints the inline
     * chip and `pre` cancels it for its own child with a descendant rule, which is more specific
     * than the utilities it overrides and therefore wins regardless of class order.
     *
     * **Fill:** `CODE_SURFACE`, the same `muted` as the inline chip, in both variants. A chat
     * fence used to take `background` on the theory that an agent turn sat in a `muted` bubble; it
     * no longer does, so the fence was the page's own colour and had no visible edge at all.
     *
     * **Overflow:** a chat fence scrolls sideways *inside itself* and never wraps. Code is laid out
     * by line, and a wrapped line of source reads as two lines of source; it scrolls the way a shell
     * block does. `min-w-0 max-w-full` holds it to the turn's
     * measure, so it is the block that scrolls and never the transcript. The `.md` document tab
     * keeps wrapping: it is a page being read, not a transcript being scanned. Tool-output blocks
     * in `transcript/parts.tsx` are separate and unchanged.
     *
     * The `<pre>` is `Fence`'s rather than an inline element because a fence may be repainted with
     * tokenized markup after its grammar loads - see `Fence`.
     */
    pre: ({ children }) => (
      <Fence
        scrolls={compact}
        className={cn(
          "m-0 rounded-md p-2 font-mono text-xs leading-relaxed text-foreground",
          CODE_SURFACE,
          compact ? cn("min-w-0 max-w-full overflow-x-auto whitespace-pre break-normal", FOCUS_RING) : "whitespace-pre-wrap break-words",
          "[&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit",
        )}
      >
        {children}
      </Fence>
    ),
    // The stamp reaches this component for a **fence** only - inline code is not a mapped block, so
    // `sourceLineProps` returns nothing for it. `Fence` re-applies the same attributes when it
    // swaps in tokenized markup; both paths have to carry them or a fence stops being an anchor
    // halfway through its own first paint.
    code: (props) => {
      const { className, ...stamp } = sourceLineProps(props);
      return (
        <code
          className={cn(
            INLINE_CODE,
            className,
          )}
          {...stamp}
        >
          {props.children}
        </code>
      );
    },
    // GFM tables. `block` + `overflow-x-auto` so a wide table scrolls itself instead of forcing
    // the bubble past its measure.
    table: (props) => {
      const { className, ...stamp } = sourceLineProps(props);
      return (
        <div className="mt-2 overflow-x-auto">
          {/* The stamp goes on the `<table>`, which is the element hast produced and so the one
              whose box the source line actually names; the scrolling wrapper is ours. */}
          {/* Zebra banding stood in for a cell grid while the app painted no rules at all. Prose
              draws the header rule and the row rules from `--tw-prose-*-borders`, which is the
              shape the banding was imitating — keeping both made a table read as two competing
              grids. `w-full` and the alignment stay: those are layout, not decoration. */}
          <table className={cn("w-full text-left", className)} {...stamp}>
            {props.children}
          </table>
        </div>
      );
    },
    // Padding and weight come from prose; the fill the header used to carry went with the banding
    // above, for the same reason. `align-top` stays — a cell holding a paragraph beside one holding
    // a word should not centre itself against it.
    th: ({ children }) => <th>{children}</th>,
    td: ({ children }) => <td className="align-top">{children}</td>,
    // GFM task lists. Already `disabled` when react-markdown emits it; the attribute is repeated
    // so a checkbox in a transcript can never be mistaken for something the reader can answer.
    input: ({ checked, type }) =>
      type === "checkbox" ? (
        <input type="checkbox" checked={checked ?? false} disabled readOnly className="mr-1 align-middle" />
      ) : null,
    /**
     * A file path, put here by `remarkFilePaths` and drawn by `FileLink`.
     *
     * The cast is the price of a component keyed on an element name that is not HTML.
     * `react-markdown`'s `Components` is keyed on the tags hast can produce, and this one is
     * produced by our own plugin - which is why an agent cannot write one directly.
     *
     * ## The label is checked against the target, and this is not belt and braces
     *
     * An agent *can* write `[README.md](secrets/other.ts)`, and `remarkFilePaths` converts such a
     * link so that `[the spec](docs/design.md)` works at all. Without the check below that is a
     * link whose label denies where it goes - the exact deception `concealedDestination` exists to
     * stop for `http` links, arriving by a different door. So the same answer is given: **show the
     * real destination beside the label** rather than make the link inert, because an inert link
     * leaves the false claim on screen and a reader who copies what they see copies the lie.
     *
     * A path that no longer parses renders as its label. That is not dead code: the attribute
     * survives a round trip through hast, and a renderer that threw on an unexpected one would
     * take the whole message down with it.
     */
    [FILE_PATH_TAG]: (props: { children?: ReactNode; [key: string]: unknown }) => {
      const raw = typeof props[FILE_PATH_ATTRIBUTE] === "string" ? props[FILE_PATH_ATTRIBUTE] : "";
      const target = parseFileRef(raw);
      if (target === undefined) return <>{props.children}</>;
      const label = flatten(props.children).trim();
      const conceals = concealsFileTarget(label, raw, target);
      const fallbackTooltip =
        !conceals && label.length > 0 && label !== raw.trim()
          ? formatFileTargetPath(target.path, target)
          : undefined;
      return (
        <FileLink target={target} fallbackTooltip={fallbackTooltip}>
          {props.children}
          {conceals ? (
            // Inside the link, so a line wrap or a stylesheet that only knows about `a` cannot
            // separate the correction from the label it corrects - `Link` places its own the same
            // way and for the same reason.
            <span data-cadre-file-destination="" className="ml-1 font-mono text-[0.85em]">
              {`(${raw})`}
            </span>
          ) : null}
        </FileLink>
      );
    },
  } as Components;
}

const COMPONENTS: Record<MarkdownVariant, Components> = {
  compact: componentsFor("compact"),
  document: componentsFor("document"),
};

/**
 * Plugin order matters: HTML is neutralised **before** soft breaks run, so a stretch of raw markup
 * that spans lines keeps its line structure once it has become text.
 *
 * `remarkFilePaths` runs **last**, and after `remarkSoftBreaks` in particular: a run of text is
 * split at its newlines first, so a path can never be matched across a line break it does not
 * actually cross. **Chat only** — a `.md` document is not a conversation, and a reader editing one
 * has the editor's own go-to-file rather than a link the renderer invented.
 *
 * `remarkAutolinkBoundaries` and `remarkWindowsBackslashes` run **first**, straight after the
 * parser: both read each node's own span of the source, which only holds until something splits or
 * invents nodes. The autolink pass goes first of the two because it may re-parse, and the backslash
 * pass must read the tree it leaves. The backslash pass is chat only, for the reason its own note
 * gives.
 */
function remarkReplyFences() {
  return (tree: { children?: unknown[] }) => {
    const visit = (raw: unknown) => {
      const node = raw as { type?: string; position?: { start: { line: number } }; data?: { hProperties?: Record<string, unknown> }; children?: unknown[] };
      if (node.type === "code" && node.position) {
        node.data ??= {};
        node.data.hProperties = { ...node.data.hProperties, "data-reply-line": node.position.start.line - 1 };
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
const CHAT_PLUGINS = [
  remarkGfm,
  remarkAutolinkBoundaries,
  remarkWindowsBackslashes,
  remarkHtmlAsText,
  remarkSoftBreaks,
  remarkFilePaths(filePathSpans, parseFileLinkUrl),
  remarkImageRows,
  // Last: it reads the file paths and images the two before it settled. See `videoMentions.ts`.
  remarkVideoMentions(mentionedVideoPath),
  remarkReplyFences,
];
/**
 * `remarkSourceLines` runs **last**, so it stamps the tree the renderer will actually walk - in
 * particular the paragraph `remarkHtmlAsText` puts where a raw-HTML block was.
 *
 * Document only. A transcript has no source editor to sync with, and the attributes would be a
 * per-turn cost paid by every message in a thread for nothing.
 */
const DOCUMENT_PLUGINS = [remarkGfm, remarkAutolinkBoundaries, remarkHtmlAsText, remarkSourceLines];

// ---------------------------------------------------------------------------
// Math, loaded on demand
// ---------------------------------------------------------------------------

/**
 * Whether this source could contain maths at all.
 *
 * Cheap and deliberately over-eager: a `$` that turns out not to delimit an expression costs one
 * module load and renders identically. The point is the other direction - a document with no `$`
 * anywhere provably has no maths, so KaTeX is never fetched for it.
 *
 * The chat surface needs two, because it only recognises `$$…$$`; see `math.ts` on `$PATH`.
 */
export function mightContainMath(text: string, variant: MarkdownVariant): boolean {
  return variant === "compact" ? text.includes("$$") : text.includes("$");
}

/** The workbench problem a failed KaTeX load raises (#750). */
export const MATH_UNAVAILABLE = "Math formulas cannot be rendered: the formula renderer did not load";

/** One import per page, shared by every renderer, and remembered so a second document paints at once. */
let mathModule: Promise<typeof import("./math.js")> | undefined;
let loadedMath: typeof import("./math.js") | undefined;
/** Whether the load failure has been said already. Reset only by the reload the card offers. */
let mathFailureReported = false;

function useMath(wanted: boolean, variant: MarkdownVariant): MathPlugins | undefined {
  const [module, setModule] = useState(loadedMath);
  useEffect(() => {
    if (!wanted || module) return;
    let live = true;
    mathModule ??= import("./math.js");
    void mathModule
      .then((resolved) => {
        loadedMath = resolved;
        if (live) setModule(resolved);
      })
      .catch((err: unknown) => {
        // A document renders without its formulas rather than not at all - the TeX source stays
        // on screen as text, which is what it was before the plugin ran. Said, though (#750): raw
        // TeX with no explanation reads as a broken renderer. Reload rather than retry, because the
        // failed `import()` is remembered by the module map (and by `mathModule`) until a reload.
        // Once per page: the rejection is cached, so every later document with a `$` in it lands
        // here too, and a card re-raised per mount would make Dismiss useless.
        if (mathFailureReported) return;
        mathFailureReported = true;
        reportWorkbenchProblem(MATH_UNAVAILABLE, err, { offerReload: true });
      });
    return () => {
      live = false;
    };
  }, [wanted, module]);
  if (!wanted || !module) return undefined;
  return variant === "compact" ? module.compactMath : module.documentMath;
}

export interface MarkdownProps {
  text: string;
  variant?: MarkdownVariant;
  className?: string;
  /**
   * The document's own URI (`cadre://<machine>/<path>`), which is what makes a relative image
   * `src` addressable. Document surfaces only; a transcript has no "here".
   */
  baseUri?: string;
  /**
   * Reads a local image the document points at. Absent means this surface reads nothing from
   * disk, which is the default and the only correct answer for agent-authored markdown.
   */
  loadImage?: MarkdownImageLoader;
}

/**
 * `memo` because `react-markdown` re-parses its input on every render, and a transcript re-renders
 * every mounted message whenever any part of the thread state changes.
 */
export const MarkdownContent = memo(function MarkdownContent({
  text,
  variant = "compact",
  className,
  baseUri,
  loadImage,
}: MarkdownProps) {
  const math = useMath(mightContainMath(text, variant), variant);
  const base = variant === "compact" ? CHAT_PLUGINS : DOCUMENT_PLUGINS;
  // Stable identities: a new plugin array or a new context value on every render would re-parse
  // the document and re-mount every image in it, on a component a transcript renders constantly.
  const remarkPlugins = useMemo(() => (math ? [...base, ...math.remark] : base), [base, math]);
  const document = useMemo(() => ({ baseUri, loadImage }), [baseUri, loadImage]);
  return (
    <div
      data-markdown={variant}
      data-markdown-math={math ? "" : undefined}
      className={cn(
        // `whitespace-normal` undoes the bubble's `pre-wrap`; see the header.
        "min-w-0 whitespace-normal break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        /*
          `@tailwindcss/typography` supplies the rhythm, the quote bar, the table rules and the list
          markers, themed from this app's own tokens rather than from `prose-invert` — see the
          `typography` block in `tailwind.config.js` for why that indirection is what makes it work
          under six runtime themes instead of two.

          **`max-w-none` is not a detail.** Prose caps itself at `65ch`, which is a good default for
          a page of prose and the wrong one here twice over: the reader asked for the transcript to
          use the pane, and `ch` is the glyph-metric unit that #38 removed from this file precisely
          because it moves when a webfont lands. The bubble decides the width; prose only styles what
          is inside it.

          `prose-sm` in a chat, where the body text is `text-sm` and prose's default `1rem` would
          make a turn larger than the interface around it.
        */
        // No `dark:prose-invert`: that swaps in prose's *own* dark palette and would overwrite the
        // token mapping above, which is the thing that makes this follow all six themes rather than
        // two. The tokens already differ per mode; there is nothing left for `invert` to do.
        "prose max-w-none",
        variant === "compact" ? "prose-sm" : "prose-base",
        /*
          Two of prose's typographic flourishes, switched off.

          It wraps inline `code` in literal backticks with `::before`/`::after`, and a blockquote in
          curly quotation marks. Both are conventions for a printed page and both are wrong here:
          the chip already says "this is code" with a fill the app chose, and a quote in a
          transcript is a *quotation of a file or a person*, not pull-quoted prose — the bar says so
          without adding punctuation the author did not write. They are also unselectable, so the
          backticks come out of a copied line as nothing at all while looking like part of it.
        */
        "prose-code:before:content-none prose-code:after:content-none",
        "[&_blockquote_p:first-of-type::before]:content-none [&_blockquote_p:last-of-type::after]:content-none",
        className,
      )}
    >
      <DocumentContext.Provider value={document}>
        <Markdown
          remarkPlugins={remarkPlugins}
          /**
           * The **only** rehype plugin, and never `rehype-raw`. KaTeX emits hast nodes that
           * `react-markdown` turns into React elements, so this adds no HTML parsing to the
           * pipeline - see `math.ts` and `remarkHtmlAsText`.
           */
          rehypePlugins={math?.rehype}
          components={COMPONENTS[variant]}
          urlTransform={urlTransform}
        >
          {text}
        </Markdown>
      </DocumentContext.Provider>
    </div>
  );
});
