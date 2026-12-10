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

/** As much of an mdast node as any plugin here looks at. */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  /** `link.url` — read and rewritten by {@link remarkFilePaths}, ignored by the other two. */
  url?: string;
  /**
   * mdast's escape hatch into hast. {@link remarkFilePaths} sets `hName`/`hProperties` on a node
   * of its own invention, which is what turns it into a `<cadre-file>` element the component map
   * can claim — see the note there about why this is not done with a URL scheme.
   */
  data?: { hName?: string; hProperties?: Record<string, string> };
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

/** Where a node sits in the source, as far as the two source-reading plugins below look. */
interface MdPosition {
  start: { offset?: number };
  end: { offset?: number };
}

/** The document being parsed, as unified hands it to a transformer. */
interface MdFile {
  value: unknown;
}

/** The node's span of the source, or `undefined` when it has none (a node a plugin invented). */
function offsets(node: MdNode): { start: number; end: number } | undefined {
  const position = node.position as MdPosition | undefined;
  const start = position?.start.offset;
  const end = position?.end.offset;
  return typeof start === "number" && typeof end === "number" && end >= start ? { start, end } : undefined;
}

function sourceOf(file: MdFile | undefined): string | undefined {
  const value = file?.value;
  if (typeof value === "string") return value;
  // A VFile may hold its document as bytes; react-markdown hands it a string, but this is cheap.
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : undefined;
}

/**
 * Where a GFM **literal** autolink should have stopped, in a run of CJK prose (#1375).
 *
 * GFM ends `http://…` at whitespace or `<`, which suits English and fails Chinese: a Chinese
 * sentence has no space after the address, so `试玩 http://127.0.0.1:56885/，方向键走` linked
 * `http://127.0.0.1:56885/，方向键走`, and the `**` an agent put round a bold address became part of
 * it too. The browser was then handed an address that does not exist.
 *
 * The stop set is the request in that issue, made concrete:
 *
 * - **CJK ideographs, kana and hangul**, and the CJK punctuation and full-width forms blocks;
 * - **the curly quotes, dashes and ellipsis** that Chinese typesetting uses from General
 *   Punctuation (`“”‘’—…`);
 * - **`*`**, which no address an agent writes contains, and which is how `**bold**` gets swallowed.
 *
 * What this costs is stated rather than hidden: a literal address whose *path* is written in Chinese
 * (`https://zh.wikipedia.org/wiki/中文`) is cut at its first Chinese character. Such an address still
 * links whole when it is written as `<https://…>` or `[label](https://…)`, which are not literals and
 * which this never touches.
 */
const AUTOLINK_STOP =
  /[*\u2014-\u201f\u2026\u2e80-\u2fdf\u3000-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/u;

/** What GFM trims off the end of a literal, plus quotes - applied again after a cut. */
const AUTOLINK_TRAILING = /[.,:;!?'"_~]+$/u;

/**
 * The end of a cut literal, trimmed the way GFM trims one: trailing punctuation, and a closing `)`
 * that has no `(` to match it - `(https://x/a)然后` is `https://x/a`, not `https://x/a)`.
 */
function trimAutolinkEnd(value: string): string {
  let kept = value;
  for (;;) {
    const before = kept;
    kept = kept.replace(AUTOLINK_TRAILING, "");
    if (kept.endsWith(")")) {
      const open = (kept.match(/\(/gu) ?? []).length;
      const close = (kept.match(/\)/gu) ?? []).length;
      if (close > open) kept = kept.slice(0, -1);
    }
    if (kept === before) return kept;
  }
}

/**
 * End GFM literal autolinks where CJK prose begins (#1375). See {@link AUTOLINK_STOP}.
 *
 * ## Why it re-parses rather than splitting the link node
 *
 * Splitting the node fixes the address and leaves the *rest of the sentence* wrong: by the time the
 * tree exists, the `**` that closed `**http://…/**` was consumed by the link, so the opening `**` is
 * stranded as literal text and nothing after the address is parsed as markdown at all. So this finds
 * every literal that needs cutting, rewrites **only those spans** of the source as CommonMark angle
 * autolinks (`<http://…/>`, which end at `>` by definition), and parses the document again. Emphasis
 * then forms around the link exactly as the author meant it.
 *
 * The rewrite is confined: only spans that the first parse already identified as literal autolinks
 * are touched, a span whose source is not exactly the link's own text is left alone, and an address
 * that `<…>` cannot carry (one with no scheme, the `www.` form, or one containing `>`) is cut at the
 * node instead - correct address, unrepaired emphasis, which is still strictly better than before.
 *
 * `file.value` is replaced with the rewritten source so that later plugins reading positions
 * ({@link remarkWindowsBackslashes}) read the text the tree was parsed from. Two characters per cut
 * are inserted on one line, so line numbers - the only part `lineMap.ts` uses - are unchanged.
 */
export const remarkAutolinkBoundaries = function (this: { parse(document: string): unknown }) {
  const parse = (document: string) => this.parse(document) as MdNode;
  /**
   * One pass: cut what can only be cut at the node, and return the spans that want the source
   * rewritten. Run twice when there are any - the re-parsed tree still holds the `www.` literals,
   * which the first pass cut on a tree that has since been thrown away.
   */
  const pass = (tree: MdNode, source: string): { start: number; end: number }[] => {
    const cuts: { start: number; end: number }[] = [];
    const walk = (node: MdNode): void => {
      const children = node.children;
      if (!children) return;
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index]!;
        if (child.type !== "link") {
          walk(child);
          continue;
        }
        const span = offsets(child);
        const label = child.children?.length === 1 ? child.children[0] : undefined;
        const text = label?.type === "text" ? (label.value ?? "") : undefined;
        const url = child.url ?? "";
        // A literal is the only link whose source *is* its text: `[x](y)` starts with `[`, `<y>` with `<`.
        if (span === undefined || text === undefined || source.slice(span.start, span.end) !== text) continue;
        if (!url.endsWith(text)) continue;
        const stop = AUTOLINK_STOP.exec(text)?.index;
        if (stop === undefined) continue;
        const kept = trimAutolinkEnd(text.slice(0, stop));
        const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]/iu.test(kept);
        if (!scheme && !/^www\.[^./]/iu.test(kept)) continue;
        if (scheme && !kept.includes(">")) {
          cuts.push({ start: span.start, end: span.start + kept.length });
          continue;
        }
        // Not expressible as `<…>`: cut the node itself and keep the rest of the text as text.
        const prefix = url.slice(0, url.length - text.length);
        children.splice(
          index,
          1,
          { ...child, url: prefix + kept, children: [{ type: "text", value: kept }] },
          { type: "text", value: text.slice(kept.length) },
        );
      }
    };
    walk(tree);
    return cuts;
  };

  return (tree: MdNode, file?: MdFile): void => {
    const source = sourceOf(file);
    if (source === undefined) return;
    let cuts = pass(tree, source);
    if (cuts.length === 0) return;
    let current = source;
    let again: MdNode = tree;
    /*
      Until nothing is left to cut: a rewrite can expose a literal the first parse had swallowed
      (`https://a/中https://b/中文` is one literal until the first is fenced off). Every round fences
      at least one more literal and the source is finite, so this ends; the cap is only a backstop.
    */
    for (let round = 0; cuts.length > 0 && round < 64; round += 1) {
      cuts.sort((a, b) => a.start - b.start);
      let rewritten = "";
      let cursor = 0;
      for (const cut of cuts) {
        rewritten += `${current.slice(cursor, cut.start)}<${current.slice(cut.start, cut.end)}>`;
        cursor = cut.end;
      }
      rewritten += current.slice(cursor);
      current = rewritten;
      again = parse(current);
      cuts = pass(again, current);
    }
    tree.children = again.children ?? [];
    if (file) file.value = current;
  };
};

/** CommonMark's backslash-escapable characters: ASCII punctuation, and nothing else. */
const ESCAPABLE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu;

function unescapeMarkdown(raw: string): string {
  return raw.replace(ESCAPABLE, "$1");
}

/**
 * Does this run of characters use `\` as a **path separator** rather than as markdown's escape?
 *
 * Rooted Windows spellings say so outright: `C:\…` and a UNC `\\server\…`. Otherwise one backslash
 * in front of a character markdown cannot escape (`games\rust`) is the evidence: there it can only
 * be a separator, so the author is writing a path and every backslash in the run is one.
 *
 * **Except when the author escaped them.** An agent that writes `C:\\Users\\you\\a.png` meant one
 * backslash each, and CommonMark already reads it that way, so a doubled backslash anywhere past a
 * UNC prefix's own pair means the run is markdown, not a raw path.
 */
function usesBackslashSeparators(run: string): boolean {
  if (/\\\\/u.test(run.slice(2))) return false;
  if (/^(?:[A-Za-z]:\\|\\\\)/u.test(run)) return true;
  return /\\(?![!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])./u.test(run);
}

/**
 * The destination exactly as written in `[label](dest)`, `![alt](dest)` or `[label]: dest`.
 *
 * Found by reading the source, then **checked** by unescaping what was read and comparing it with
 * the URL the parser produced: a mismatch (an entity reference, say, or a label containing `](`)
 * returns `undefined`, and the caller leaves the node as the parser built it.
 */
function rawDestination(source: string, url: string, opener: "](" | "]:"): string | undefined {
  for (let at = source.indexOf(opener); at >= 0; at = source.indexOf(opener, at + 1)) {
    let cursor = at + 2;
    while (cursor < source.length && /[ \t\r\n]/u.test(source[cursor]!)) cursor += 1;
    let raw: string;
    if (source[cursor] === "<") {
      const close = source.indexOf(">", cursor + 1);
      if (close < 0) continue;
      raw = source.slice(cursor + 1, close);
    } else {
      let depth = 0;
      let end = cursor;
      for (; end < source.length; end += 1) {
        const char = source[end]!;
        if (/\s/u.test(char)) break;
        if (char === "\\") {
          end += 1;
          continue;
        }
        if (char === "(") depth += 1;
        if (char === ")") {
          if (depth === 0) break;
          depth -= 1;
        }
      }
      raw = source.slice(cursor, end);
    }
    if (unescapeMarkdown(raw) !== url) continue;
    // The node's *own* destination ends the node: after it, only an optional title and `)` (or, for
    // a definition, an optional title). A `](` inside a code span in the label is not that.
    const after = source.slice(rawEnd(source, cursor, raw));
    const tail =
      opener === "]("
        ? /^\s*(?:(?:"[^"]*"|'[^']*'|\([^)]*\))\s*)?\)$/u
        : /^\s*(?:(?:"[^"]*"|'[^']*'|\([^)]*\))\s*)?$/u;
    if (tail.test(after)) return raw;
  }
  return undefined;
}

/** Where a destination read at `cursor` ends in the source, including its angle brackets. */
function rawEnd(source: string, cursor: number, raw: string): number {
  return source[cursor] === "<" ? cursor + raw.length + 2 : cursor + raw.length;
}

/**
 * Put back the backslashes markdown took out of a Windows path (#1374).
 *
 * CommonMark lets `\` escape any ASCII punctuation, so `C:\Users\me\project\.tools\shot.png` parses
 * as `C:\Users\me\project.tools\shot.png`: `\.` was read as "a literal dot". An agent on Windows
 * writes exactly that, and the result named a file that does not exist - "cannot find this image"
 * for an image that is plainly there. GitHub renders the same text the same wrong way; this is not
 * a parser bug, it is the wrong grammar for a path.
 *
 * So for text, image and link destinations, and link definitions, a **run that uses backslashes as
 * separators** ({@link usesBackslashSeparators}) is restored to its raw spelling from the source.
 * Everything else keeps CommonMark's meaning - `\*not bold\*` is still two asterisks.
 *
 * Chat only. A `.md` file is a document written for a markdown renderer, whose author meant
 * CommonMark; an agent's reply is prose with paths in it.
 *
 * Runs **directly after the parser**, before anything that splits or invents nodes, because it can
 * only trust a node whose position still spans its own source. Any disagreement between the source
 * and the parsed value that is not an escape (an entity reference, for one) leaves the node alone.
 */
export const remarkWindowsBackslashes: MdPlugin = () => (tree, file?: MdFile) => {
  const source = sourceOf(file);
  if (source === undefined) return;
  const walk = (node: MdNode): void => {
    const span = offsets(node);
    if (span !== undefined) {
      const raw = source.slice(span.start, span.end);
      if (node.type === "text" && raw.includes("\\") && unescapeMarkdown(raw) === node.value) {
        node.value = raw.replace(/\S+/gu, (run) => (usesBackslashSeparators(run) ? run : unescapeMarkdown(run)));
      } else if ((node.type === "image" || node.type === "link" || node.type === "definition") && node.url) {
        const written = rawDestination(raw, node.url, node.type === "definition" ? "]:" : "](");
        if (written !== undefined && usesBackslashSeparators(written)) node.url = written;
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
};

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

/** The element name a path becomes, claimed by the component map in `Markdown.tsx`. */
export const FILE_PATH_TAG = "cadre-file";

/** Where the path is carried across into hast. A `data-*` name, because hast lower-cases the rest. */
export const FILE_PATH_ATTRIBUTE = "data-cadre-path";

/** The one thing this plugin needs to know, injected so `plugins.ts` stays free of the grammar. */
export type FilePathMatcher = (text: string) => { start: number; end: number }[];

/** Resolve a markdown link's destination to a normalized file path, or `undefined` to leave it alone. */
export type FileLinkMatcher = (url: string) => string | undefined;

/**
 * Mark file paths in prose, so `Markdown.tsx` can draw them as links.
 *
 * ## Why a custom element and not a link with a scheme
 *
 * The obvious shape is to emit an mdast `link` whose url is `cadre-file:…` and to dispatch on it in
 * the `a` component. It was rejected: `react-markdown` sanitizes hrefs with `defaultUrlTransform`,
 * so the scheme would have to be allowed through — and widening that sanitizer in a renderer whose
 * input is model output is a bigger change than a node type nobody can author. A `cadreFilePath`
 * node exists only *after* this plugin has run, so no markdown an agent writes produces one
 * directly.
 *
 * **That is not, by itself, protection against a link whose label denies its target**, and it would
 * be a comfortable place to stop and be wrong. The `link` branch below deliberately converts a
 * relative link — that is what makes `[the spec](docs/design.md)` work — so an agent writing
 * `[README.md](secrets/other.ts)` gets a `cadreFilePath` whose label says one file and whose target
 * is another. What answers that is the renderer, which shows the real destination beside a label
 * that differs from it; see the `cadre-file` entry in `Markdown.tsx`. Both halves are needed, and
 * neither is sufficient.
 *
 * ## What it walks
 *
 * `text` nodes are split. A whole `inlineCode` node is converted when *all* of it is a path, which
 * is how agents write them (`` `src/App.tsx` ``); a code span with prose in it is left alone rather
 * than cut up, because splitting a code span changes what it says.
 *
 * `link` subtrees are **not** descended into — a link inside a link is not a tree the renderer can
 * draw. A link that this app cannot open (a relative one, which `Markdown.tsx` renders as dead
 * text) is converted whole instead when its url is a path, which is what makes
 * `[the spec](docs/design.md)` clickable rather than inert.
 *
 * `code` (a fence) is skipped by construction: it carries its text in `value` and has no children,
 * so the walk never reaches into it.
 */
export const remarkFilePaths =
  (match: FilePathMatcher, matchLink?: FileLinkMatcher): MdPlugin =>
  () =>
  (tree) => {
    const mark = (text: string): MdNode => ({
      type: "cadreFilePath",
      data: { hName: FILE_PATH_TAG, hProperties: { [FILE_PATH_ATTRIBUTE]: text } },
      children: [{ type: "text", value: text }],
    });

    const walk = (node: MdNode): void => {
      const children = node.children;
      if (!children) return;
      // Backwards, because a splice below replaces one child with several — `remarkSoftBreaks`
      // records the same reason for the same shape.
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index]!;
        if (child.type === "link") {
          const url = child.url ?? "";
          const matched =
            matchLink !== undefined
              ? matchLink(url)
              : match(url).some((span) => span.start === 0 && span.end === url.length)
                ? url
                : undefined;
          if (matched !== undefined) {
            children[index] = {
              type: "cadreFilePath",
              // When `matchLink` supplies the decoded path, omit `data-cadre-from: "link"` so
              // downstream readers (`videoMentions.ts`) do not decode percent-escapes a second time.
              data: {
                hName: FILE_PATH_TAG,
                hProperties:
                  matchLink !== undefined
                    ? { [FILE_PATH_ATTRIBUTE]: matched }
                    : { [FILE_PATH_ATTRIBUTE]: matched, "data-cadre-from": "link" },
              },
              children: child.children ?? [],
            };
          }
          continue;
        }
        if (child.type === "inlineCode") {
          const value = child.value ?? "";
          if (match(value).some((span) => span.start === 0 && span.end === value.length)) {
            // **Wrapped, not replaced.** A code span keeps its monospace chip and becomes
            // clickable; converting it to plain text would have taken the chip away from every
            // `` `src/App.tsx` `` an agent writes, which is most of the paths in a transcript.
            children[index] = {
              type: "cadreFilePath",
              data: { hName: FILE_PATH_TAG, hProperties: { [FILE_PATH_ATTRIBUTE]: value } },
              children: [child],
            };
          }
          continue;
        }
        if (child.type !== "text") {
          walk(child);
          continue;
        }
        const value = child.value ?? "";
        const spans = match(value);
        if (spans.length === 0) continue;
        const pieces: MdNode[] = [];
        let cursor = 0;
        for (const span of spans) {
          if (span.start > cursor) {
            pieces.push({ type: "text", value: value.slice(cursor, span.start) });
          }
          pieces.push(mark(value.slice(span.start, span.end)));
          cursor = span.end;
        }
        if (cursor < value.length) pieces.push({ type: "text", value: value.slice(cursor) });
        children.splice(index, 1, ...pieces);
      }
    };
    walk(tree);
  };

/** The element a run of images becomes, claimed by the component map in `Markdown.tsx`. */
export const IMAGE_ROW_TAG = "cadre-image-row";

/** A paragraph that holds images and nothing else but the space and line breaks between them. */
function imagesOnly(node: MdNode): MdNode[] | undefined {
  if (node.type !== "paragraph" || !node.children) return undefined;
  const images: MdNode[] = [];
  for (const child of node.children) {
    // `imageReference` is `![alt][label]` with a definition elsewhere; one without a definition
    // never parses as a reference, so every one here is an image.
    if (child.type === "image" || child.type === "imageReference") images.push(child);
    else if (child.type === "break") continue;
    else if (child.type === "text" && (child.value ?? "").trim() === "") continue;
    else return undefined;
  }
  return images.length > 0 ? images : undefined;
}

/**
 * Lay a run of images in an answer side by side (#1381).
 *
 * An agent shows three screenshots as three paragraphs, or as three lines of one paragraph, and
 * each used to take a full-height tile of its own on its own line: the reader scrolled to compare
 * pictures meant to be compared. A **run** is one or more consecutive paragraphs that hold only
 * images (and the blank space or line breaks between them); when it holds two or more images it
 * becomes one `<cadre-image-row>` element whose children are those images, in order, which
 * `Markdown.tsx` draws as one wrapping row sharing one lightbox.
 *
 * An image *in a sentence* is left where it is — it is part of the prose — and so is a lone image,
 * which has nothing to sit beside. A linked image (`[![](a.png)](…)`) is a link, not an image, and
 * ends the run. Chat only, like the other chat plugins: a `.md` document is laid out by its author.
 */
export const remarkImageRows: MdPlugin = () => (tree) => {
  const walk = (node: MdNode): void => {
    const children = node.children;
    if (!children) return;
    const out: MdNode[] = [];
    let run: { paragraphs: MdNode[]; images: MdNode[] } | undefined;
    const flush = () => {
      if (run === undefined) return;
      if (run.images.length >= 2) {
        // Spanning the paragraphs it replaces, for anything that reads a node's place in the source.
        const first = run.paragraphs[0]!.position as MdPosition | undefined;
        const last = run.paragraphs[run.paragraphs.length - 1]!.position as MdPosition | undefined;
        out.push({
          type: "cadreImageRow",
          data: { hName: IMAGE_ROW_TAG },
          children: run.images,
          ...(first && last ? { position: { start: first.start, end: last.end } } : {}),
        });
      } else {
        out.push(...run.paragraphs);
      }
      run = undefined;
    };
    for (const child of children) {
      const images = imagesOnly(child);
      if (images) {
        run ??= { paragraphs: [], images: [] };
        run.paragraphs.push(child);
        run.images.push(...images);
        continue;
      }
      flush();
      walk(child);
      out.push(child);
    }
    flush();
    children.splice(0, children.length, ...out);
  };
  walk(tree);
};
