/**
 * Source lines, stamped onto the rendered document so the two halves of a side-by-side view can
 * find each other.
 *
 * ## What is stamped, and why the set is small
 *
 * `class="code-line"` plus a **0-based** `data-line`, on the same narrow set of block nodes VS
 * Code's `markdown-language-features` marks up: heading, paragraph, blockquote, listItem, code,
 * table, thematicBreak, html, definition, footnoteDefinition.
 *
 * The narrowness is the whole point. `scrollSync.ts` consumes these as a sequence that must be
 * non-decreasing in *both* line and vertical position, and then binary-searches it. Stamping every
 * block node - a `list` alongside its `listItem`s, say - produces entries whose rectangles are
 * exactly coincident, which makes the search's ordering assumption false and its answer arbitrary.
 * Containers are therefore left unstamped and their children carry the lines. (`blockquote` and
 * `listItem` *are* containers and *are* stamped, because VS Code stamps them; the coincidence that
 * causes is defused at consumption instead - see `elementBounds`.)
 *
 * 0-based, because every line calculation downstream is a port of VS Code's and staying on their
 * numbering keeps the arithmetic identical. The one conversion to Monaco's 1-based lines happens at
 * the editor boundary and nowhere else.
 *
 * ## Where the attributes actually land (measured, not assumed)
 *
 * `mdast-util-to-hast` applies `data.hProperties` to the element it builds for the node - which for
 * a fenced block is the inner **`<code>`**, not the `<pre>` that wraps it:
 *
 * ```html
 * <pre><code class="code-line" data-line="11" data-end-line="14">const a = 1;
 * </code></pre>
 * ```
 *
 * That is the same shape markdown-it produces, so VS Code's rule - "a `CODE` whose parent is a
 * `PRE` maps the `PRE`, with the `CODE` as its interior" - ports across unchanged. The design spec
 * asserted the opposite (that `hProperties` land on the `<pre>`); it is wrong, and this was checked
 * by rendering the real pipeline rather than by reading `mdast-util-to-hast`.
 *
 * ## `endLine` comes from the AST
 *
 * VS Code's preview script counts newlines in the rendered text because at that point it has no
 * syntax tree. We do: `position.end.line - 1` is the fence's closing line, which is exactly the
 * bottom of the box the `<pre>` occupies. Counting newlines instead is off by the fence markers and
 * by the trailing-newline every `code` node carries.
 */

/** As much of an mdast node as the stamping walk looks at. */
interface MdNode {
  type: string;
  position?: { start: { line: number }; end: { line: number } };
  data?: { hProperties?: Record<string, unknown> };
  children?: MdNode[];
  /** A fenced block's info string. See {@link remarkSourceLines} on why this file has to know. */
  lang?: string | null;
}

type MdPlugin = () => (tree: MdNode) => void;

/**
 * The stamped set. Deliberately equal to VS Code's; see the header on why widening it breaks the
 * search rather than improving it.
 */
const STAMPED = new Set([
  "heading",
  "paragraph",
  "blockquote",
  "listItem",
  "code",
  "table",
  "thematicBreak",
  "html",
  "definition",
  "footnoteDefinition",
]);

/** The class every mapped element carries. Same name as VS Code's, for the same reason. */
export const CODE_LINE_CLASS = "code-line";

/**
 * Stamp `class="code-line"` and `data-line` (0-based) onto the block nodes above.
 *
 * Must run **after** `remarkHtmlAsText`, which replaces an `html` node with a paragraph carrying
 * the same `position` - stamping first would put the attributes on a node that is about to be
 * thrown away, and the reader would lose every raw-HTML block as an anchor.
 */
export const remarkSourceLines: MdPlugin = () => (tree) => {
  const walk = (node: MdNode): void => {
    if (STAMPED.has(node.type) && node.position) {
      const data = (node.data ??= {});
      const properties = (data.hProperties ??= {});
      const classes = [CODE_LINE_CLASS];
      /**
       * `language-<lang>` is re-added here, and it is not belt and braces.
       *
       * `mdast-util-to-hast`'s `code` handler sets `className: ['language-ts']` on the element it
       * builds and *then* spreads `data.hProperties` over the result, so a `className` in
       * `hProperties` replaces it outright. Stamping a fence without this therefore silently
       * un-highlights every fenced block in the document - `tokenizeFence` reads the language off
       * that class and gets nothing. Caught by `fence.test.tsx`, which is exactly the sort of
       * second-order breakage a "just add an attribute" change is expected not to have.
       */
      if (node.type === "code" && node.lang) classes.unshift(`language-${node.lang}`);
      properties.className = mergeClass(properties.className, classes);
      properties["data-line"] = node.position.start.line - 1;
      if (node.type === "code") properties["data-end-line"] = node.position.end.line - 1;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
};

function mergeClass(existing: unknown, added: readonly string[]): string[] {
  if (Array.isArray(existing)) return [...existing.map(String), ...added];
  if (typeof existing === "string" && existing) return [...existing.split(/\s+/), ...added];
  return [...added];
}

// ---------------------------------------------------------------------------
// The consumption side of the stamp, inside the React components
// ---------------------------------------------------------------------------

/** The attributes a stamped element must re-emit, once validated. */
export interface SourceLineProps {
  className?: string;
  "data-line"?: number;
  "data-end-line"?: number;
}

/**
 * The line attributes react-markdown handed a component, validated.
 *
 * **Extracted, never spread.** This renderer draws model output, so the component map copies the
 * three attributes it understands rather than forwarding whatever hast produced - a `remark` plugin
 * (ours or a future one) cannot turn into a path for arbitrary attributes on a DOM node this way.
 * Non-numeric or negative values are dropped instead of being passed through as strings, because
 * `scrollSync.ts` parses them back and a `NaN` there silently corrupts a binary search.
 */
export function sourceLineProps(props: unknown): SourceLineProps {
  const source = (props ?? {}) as Record<string, unknown>;
  const line = numeric(source["data-line"]);
  if (line === undefined) return {};
  const endLine = numeric(source["data-end-line"]);
  return {
    className: CODE_LINE_CLASS,
    "data-line": line,
    ...(endLine === undefined ? {} : { "data-end-line": endLine }),
  };
}

function numeric(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}
