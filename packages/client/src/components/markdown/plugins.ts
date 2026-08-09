/**
 * The two remark plugins CADRE adds to a stock `react-markdown` pipeline.
 *
 * Both are ~20 lines, so they live here rather than as dependencies: `remark-breaks` and a
 * "show the HTML" plugin would be two more packages in a tree that is already 90-odd transitive
 * modules deep, for code short enough to read in one screen.
 *
 * They are typed structurally (`MdNode`) instead of against `@types/mdast`. mdast's own types are
 * a discriminated union over ~25 node types and every mutation below would need a cast through
 * `unknown` to satisfy it; the walk only ever asks two questions - "does this node have children"
 * and "what is its type" - so a two-field shape is both honest and enough.
 */

/** As much of an mdast node as either plugin looks at. */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  /**
   * Where the node came from in the source. Neither plugin reads it, but
   * {@link remarkHtmlAsText} must **carry it across** the node it replaces: `lineMap.ts` stamps
   * `data-line` from `position` and runs after this, so an html block rewritten without one would
   * silently stop being a scroll anchor.
   */
  position?: unknown;
}

/** A remark plugin: a factory returning a tree transformer. */
type MdPlugin = () => (tree: MdNode) => void;

/**
 * mdast containers whose children must be *block* content.
 *
 * A block-level `html` node sitting in one of these cannot be replaced by a bare `text` node -
 * `remark-rehype` would emit a stray text child of `<blockquote>`/root - so it is wrapped in a
 * paragraph. Everywhere else (inside a paragraph, a heading, a table cell) `html` is inline and a
 * text node is exactly right.
 */
const BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

/**
 * Render embedded HTML as **literal text** instead of dropping it.
 *
 * ## Why not `rehype-raw`
 *
 * This renderer draws model output. `react-markdown` deliberately ignores HTML unless
 * `rehype-raw` is added, and adding it would hand an agent - or anyone who can get text into a
 * transcript - a direct path to `<script>`, `<iframe>`, `onerror=` and every other injection this
 * app's CSP exists to make unnecessary. **Do not add `rehype-raw`**, and do not add it "just for
 * the `.md` preview": the preview reads files an agent writes.
 *
 * ## Why not simply drop it either
 *
 * Ignoring HTML is safe but silent, and silence is its own defect: before markdown rendering, an
 * agent that emitted `<div>` showed you `<div>`. If the renderer swallowed it, a malformed reply
 * would look like a *shorter* reply, and the reader would have no way to tell the difference
 * between "the model said nothing here" and "the model said something this renderer refused to
 * show". So the raw source is converted to a text node, which React escapes on the way out - the
 * markup is visible, exactly as it was before, and cannot execute.
 */
export const remarkHtmlAsText: MdPlugin = () => (tree) => {
  const walk = (node: MdNode): void => {
    const children = node.children;
    if (!children) return;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      if (child.type === "html") {
        // `position` is copied onto both the replacement and the text inside it: the block form is
        // what `remarkSourceLines` stamps, and losing it would drop every raw-HTML block out of the
        // scroll map - invisibly, since the text still renders.
        const text: MdNode = { type: "text", value: child.value ?? "", position: child.position };
        children[index] = BLOCK_PARENTS.has(node.type)
          ? { type: "paragraph", children: [text], position: child.position }
          : text;
      } else {
        walk(child);
      }
    }
  };
  walk(tree);
};

/**
 * Turn every single newline into a hard break, the way GitHub comments do.
 *
 * Chat turns are the reason. In CommonMark a lone newline is *not* a break, so
 *
 * ```text
 * Changed:
 * packages/relay/src/forward.ts
 * packages/relay/src/index.ts
 * ```
 *
 * reflows into one run-on line. Agents emit exactly that shape constantly, and the transcript
 * rendered it correctly for as long as it was `whitespace-pre-wrap` plain text - so a markdown
 * renderer without this is a straight regression on the most common message in the app.
 *
 * Only applied to the **chat** surface. A `.md` file on disk is a document whose author meant
 * CommonMark's paragraph reflow, and breaking every wrapped line there would be wrong.
 *
 * Literal newlines inside `code` and `inlineCode` are untouched: those nodes carry their text in
 * `value` and have no `children`, so the walk never descends into them.
 */
export const remarkSoftBreaks: MdPlugin = () => (tree) => {
  const walk = (node: MdNode): void => {
    const children = node.children;
    if (!children) return;
    // Backwards, because a splice below replaces one child with several and would otherwise
    // shift the indices this loop has not visited yet.
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index]!;
      if (child.type !== "text") {
        walk(child);
        continue;
      }
      const value = child.value ?? "";
      if (!value.includes("\n")) continue;
      const pieces: MdNode[] = [];
      value.split("\n").forEach((line, lineIndex) => {
        if (lineIndex > 0) pieces.push({ type: "break" });
        pieces.push({ type: "text", value: line });
      });
      children.splice(index, 1, ...pieces);
    }
  };
  walk(tree);
};
