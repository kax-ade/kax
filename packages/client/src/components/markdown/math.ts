/**
 * TeX math, loaded only by a document that has some.
 *
 * ## Why this is a separate module
 *
 * KaTeX is ~280 KB of JavaScript, a 25 KB stylesheet and twenty font files, and the overwhelming
 * majority of markdown this app renders - every chat turn, every README - contains no maths at
 * all. So the plugins live behind a dynamic `import()` that `MarkdownContent` only reaches when
 * the source actually carries a `$`; a math-free document pays for one `String.includes`. Vite
 * emits this module, its stylesheet and its fonts as their own chunks, so nothing here is in the
 * main bundle and the fonts are fetched only once a formula is on screen.
 *
 * ## KaTeX's HTML is the only HTML in the pipeline, and it stays that way
 *
 * `remarkHtmlAsText` exists so that no HTML an author wrote is ever rendered as markup. KaTeX
 * output is the single exception, and it is only tolerable because KaTeX builds that output
 * itself from a parsed expression:
 *
 * - `trust: false` - KaTeX's own switch for the commands that emit author-controlled markup
 *   (`\href`, `\url`, `\includegraphics`, `\htmlClass` and friends). With it off, every one of
 *   them is rendered as an error node instead of as HTML.
 * - `strict: "ignore"` - a malformed or non-standard construct is drawn as best it can be rather
 *   than throwing. The alternative is a document that renders nothing because of one typo.
 * - `throwOnError: false` with a visible `errorColor`, so a broken formula is a red formula and
 *   not a blank space; a renderer that silently drops content is the failure mode this package's
 *   HTML handling was written to avoid.
 *
 * Note that these are hast nodes, not a string: `react-markdown` turns them into React elements,
 * so nothing here goes near `dangerouslySetInnerHTML`.
 *
 * ## `$5 and $10` is not an equation
 *
 * Single-dollar text math is what VS Code's preview does and what a `.md` author expects, so the
 * **document** surface has it. The **chat** surface does not: a transcript is full of `$PATH`,
 * `$5` and `${VAR}`, and `$5 and $10 today` parses as inline math containing "5 and " - a
 * regression on the most common message in the app in exchange for a feature agents rarely use.
 * Two or more dollars still work there, so `$$E = mc^2$$` renders in a chat turn.
 */

import type { Options } from "react-markdown";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";

/** Derived from `react-markdown`'s own props rather than from `unified`, which is not a direct dependency. */
export interface MathPlugins {
  remark: NonNullable<Options["remarkPlugins"]>;
  rehype: NonNullable<Options["rehypePlugins"]>;
}

const KATEX_OPTIONS = {
  // See the header. Not defaults being restated for decoration - `trust` is the one that decides
  // whether author text can become an anchor or an image.
  trust: false,
  strict: "ignore",
  throwOnError: false,
  errorColor: "var(--destructive, #b91c1c)",
  // HTML for sighted readers, MathML for assistive technology. React 18 puts `<math>` in the
  // MathML namespace itself, so this is real MathML rather than unknown HTML elements.
  output: "htmlAndMathml",
} as const;

/** Both surfaces render the same maths; they disagree only about what starts an expression. */
export const documentMath: MathPlugins = {
  remark: [[remarkMath, { singleDollarTextMath: true }]],
  rehype: [[rehypeKatex, KATEX_OPTIONS]],
};

export const compactMath: MathPlugins = {
  remark: [[remarkMath, { singleDollarTextMath: false }]],
  rehype: [[rehypeKatex, KATEX_OPTIONS]],
};
