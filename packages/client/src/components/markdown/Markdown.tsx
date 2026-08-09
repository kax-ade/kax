import { memo, type AnchorHTMLAttributes } from "react";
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
      onClick={open}
      onAuxClick={open}
    >
      {children}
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
  const heading = (size: string, weight = "font-semibold") =>
    cn(compact ? "mt-3" : "mt-5", "mb-1", weight, size);
  /**
   * Code has to sit on the *other* surface from whatever is behind it, and the two variants have
   * opposite backgrounds: a chat bubble is filled `muted` (or `primary`), a document page is
   * `background`. The runtime themes collapse muted/accent/card/secondary onto one surface value,
   * so these two are the only distinct fills there are - picking the wrong one makes a fenced
   * block invisible except for its border.
   */
  const codeSurface = compact ? "bg-background" : "bg-muted";
  return {
    h1: ({ children }) => <h1 className={heading(compact ? "text-base" : "text-xl", "font-bold")}>{children}</h1>,
    h2: ({ children }) => <h2 className={heading(compact ? "text-base" : "text-lg")}>{children}</h2>,
    h3: ({ children }) => <h3 className={heading("text-sm", compact ? "font-bold" : "font-semibold")}>{children}</h3>,
    h4: ({ children }) => <h4 className={heading("text-sm")}>{children}</h4>,
    h5: ({ children }) => <h5 className={heading("text-sm", "font-medium")}>{children}</h5>,
    h6: ({ children }) => (
      <h6 className={cn(heading("text-sm", "font-medium"), "text-muted-foreground")}>{children}</h6>
    ),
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
