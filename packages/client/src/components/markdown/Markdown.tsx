import { isValidElement, memo, type AnchorHTMLAttributes, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { usePlatform } from "../../platform/context.js";
import { cn } from "../../lib/utils.js";
import { remarkHtmlAsText, remarkSoftBreaks } from "./plugins.js";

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
 * `<img>` is neutralised for a related reason - see `Image`.
 *
 * ## Styling
 *
 * Explicit, because there is no `@tailwindcss/typography` here. Two more constraints shape it:
 *
 * - **Colours are solid tokens only.** The theme tokens are bare `var(--x)` with no
 *   `<alpha-value>` slot, so `bg-muted/30` emits no rule at all (same trap documented in
 *   `transcript/parts.tsx`). And the runtime themes collapse `--muted`/`--accent`/`--card`/
 *   `--secondary` onto one surface value, so only `background`, `surface`, `border` and `primary`
 *   are genuinely distinct.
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
      <span className={className} title={target || undefined} data-markdown-link="inert">
        {children}
      </span>
    );
  }
  const open = (event: { preventDefault(): void }) => {
    event.preventDefault();
    platform.openExternal(target);
  };
  const concealed = concealedDestination(flatten(children), target);
  return (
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
      className={className}
      data-markdown-link="external"
      data-markdown-link-conceals={concealed}
      title={concealed ? target : undefined}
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
}

/**
 * Images are not rendered, they are *described*.
 *
 * An `<img>` whose `src` a model chose is an outbound request the reader did not ask for - a
 * tracking pixel at best. The shipped CSP (`img-src 'self' data:`) already blocks the remote case,
 * which means the honest choice is between a broken-image glyph and saying what was there; and a
 * CSP violation from a transcript would also fail `e2e/csp.spec.ts`, which asserts zero.
 */
function Image({ alt, src, title }: { alt?: string; src?: unknown; title?: string }) {
  const label = alt || title || "image";
  return (
    <span
      className="rounded border border-border bg-background px-1 font-mono text-xs text-muted-foreground"
      title={typeof src === "string" ? src : undefined}
      data-markdown-image=""
    >
      {`[image: ${label}]`}
    </span>
  );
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
    return ({ children }: { children?: ReactNode }) => <Tag className={className}>{children}</Tag>;
  };
  /**
   * Code has to sit on the *other* surface from whatever is behind it, and the two variants have
   * opposite backgrounds: a chat bubble is filled `muted` (or `primary`), a document page is
   * `background`. The runtime themes collapse muted/accent/card/secondary onto one surface value,
   * so these two are the only distinct fills there are - picking the wrong one makes a fenced
   * block invisible except for its border.
   */
  const codeSurface = compact ? "bg-background" : "bg-muted";
  return {
    h1: heading(1, compact ? "text-base" : "text-xl", "font-bold"),
    h2: heading(2, compact ? "text-base" : "text-lg"),
    h3: heading(3, "text-sm", compact ? "font-bold" : "font-semibold"),
    h4: heading(4, "text-sm"),
    h5: heading(5, "text-sm", "font-medium"),
    h6: heading(6, cn("text-sm", "text-muted-foreground"), "font-medium"),
    p: ({ children }) => <p className="mt-2">{children}</p>,
    ul: ({ children }) => <ul className="mt-2 list-disc space-y-1 pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="mt-2 list-decimal space-y-1 pl-5">{children}</ol>,
    // A "loose" list wraps each item's text in its own paragraph, which would inherit `p`'s
    // top margin and double every gap. The first paragraph in an item is therefore flattened.
    li: ({ children }) => <li className="[&>p]:mt-0 [&>p~p]:mt-2">{children}</li>,
    blockquote: ({ children }) => (
      <blockquote className="mt-2 border-l-2 border-border pl-3 text-muted-foreground">{children}</blockquote>
    ),
    hr: () => <hr className="my-3 border-border" />,
    /**
     * The anchor's *colour* is set here rather than in `Link`, because it depends on what is
     * behind it. In a chat the reader's own bubble is filled with `primary`, where `text-primary`
     * is invisible - so a compact link inherits the bubble's own colour and is marked by its
     * underline alone. A document always sits on `background`, where `primary` is legible and
     * reads as a link at a glance.
     */
    a: (props) => (
      <Link {...props} className={cn("underline underline-offset-2", compact ? "text-inherit" : "text-primary")} />
    ),
    img: Image,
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
     * Wrapping rather than `overflow-x-auto`: a chat bubble is at most 75ch wide and a horizontal
     * scrollbar inside a vertically scrolling transcript is a trap. Same choice the hand-written
     * tool-output blocks in `transcript/parts.tsx` already make.
     */
    pre: ({ children }) => (
      <pre
        className={cn(
          "mt-2 whitespace-pre-wrap break-words rounded-md border border-border p-2 font-mono text-xs leading-relaxed text-foreground",
          codeSurface,
          "[&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit",
        )}
      >
        {children}
      </pre>
    ),
    code: ({ children }) => (
      <code className={cn("rounded border border-border px-1 py-0.5 font-mono text-[0.9em] text-foreground", codeSurface)}>
        {children}
      </code>
    ),
    // GFM tables. `block` + `overflow-x-auto` so a wide table scrolls itself instead of forcing
    // the bubble past its measure.
    table: ({ children }) => (
      <div className="mt-2 overflow-x-auto">
        <table className="w-full border-collapse text-left">{children}</table>
      </div>
    ),
    th: ({ children }) => (
      <th className={cn("border border-border px-2 py-1 font-semibold", codeSurface)}>{children}</th>
    ),
    td: ({ children }) => <td className="border border-border px-2 py-1 align-top">{children}</td>,
    // GFM task lists. Already `disabled` when react-markdown emits it; the attribute is repeated
    // so a checkbox in a transcript can never be mistaken for something the reader can answer.
    input: ({ checked, type }) =>
      type === "checkbox" ? (
        <input type="checkbox" checked={checked ?? false} disabled readOnly className="mr-1 align-middle" />
      ) : null,
  };
}

const COMPONENTS: Record<MarkdownVariant, Components> = {
  compact: componentsFor("compact"),
  document: componentsFor("document"),
};

/**
 * Plugin order matters: HTML is neutralised **before** soft breaks run, so a stretch of raw markup
 * that spans lines keeps its line structure once it has become text.
 */
const CHAT_PLUGINS = [remarkGfm, remarkHtmlAsText, remarkSoftBreaks];
const DOCUMENT_PLUGINS = [remarkGfm, remarkHtmlAsText];

export interface MarkdownProps {
  text: string;
  variant?: MarkdownVariant;
  className?: string;
}

/**
 * `memo` because `react-markdown` re-parses its input on every render, and a transcript re-renders
 * every mounted message whenever any part of the thread state changes.
 */
export const MarkdownContent = memo(function MarkdownContent({
  text,
  variant = "compact",
  className,
}: MarkdownProps) {
  return (
    <div
      data-markdown={variant}
      className={cn(
        // `whitespace-normal` undoes the bubble's `pre-wrap`; see the header.
        "min-w-0 whitespace-normal break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className,
      )}
    >
      <Markdown
        remarkPlugins={variant === "compact" ? CHAT_PLUGINS : DOCUMENT_PLUGINS}
        // No `rehypePlugins`, and in particular no `rehype-raw`. See `remarkHtmlAsText`.
        components={COMPONENTS[variant]}
      >
        {text}
      </Markdown>
    </div>
  );
});
