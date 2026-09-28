import { useEffect, useState } from "react";
import { tokenizeFence } from "../components/markdown/tokenize.js";

/**
 * Syntax colour for diff rows, through the same VS Code tokenizer the chat's fenced code uses (see
 * `components/markdown/tokenize.ts` for why that one and not a second highlighter).
 *
 * The rows of one hunk are tokenized as one text and the result split back at its `<br/>`s, so a
 * multi-line string or comment keeps its colour across rows. Removed and added lines are interleaved
 * in that text, which can confuse a grammar across a block boundary; the cost is an odd colour, never
 * a wrong character, because the characters are escaped source and the shape was validated whole.
 */

/** Extension to a language the tokenizer knows by name or id. Unknown extensions stay plain. */
const EXTENSION_LANGUAGE: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascriptreact",
  json: "json",
  jsonc: "jsonc",
  rs: "rust",
  go: "go",
  py: "python",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  md: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  lua: "lua",
  gd: "gdscript",
};

export function languageOfPath(path: string): string | undefined {
  const name = path.split(/[\\/]/).pop() ?? "";
  if (/^dockerfile$/i.test(name)) return "dockerfile";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  return EXTENSION_LANGUAGE[name.slice(dot + 1).toLowerCase()];
}

const WRAPPER_OPEN = '<div class="monaco-tokenized-source">';
const WRAPPER_CLOSE = "</div>";

/**
 * One HTML string per input line, or `null` when the lines stay plain (no workbench, no grammar,
 * or a result whose line count does not match - never a partial colouring).
 */
export async function tokenizeLines(lines: readonly string[], language: string): Promise<string[] | null> {
  if (lines.length === 0) return [];
  const html = await tokenizeFence(lines.join("\n"), language);
  if (html === null || !html.startsWith(WRAPPER_OPEN) || !html.endsWith(WRAPPER_CLOSE)) return null;
  const rows = html.slice(WRAPPER_OPEN.length, html.length - WRAPPER_CLOSE.length).split("<br/>");
  // The tokenizer ends the last line with a `<br/>` of its own on some versions.
  if (rows.length === lines.length + 1 && rows[rows.length - 1] === "") rows.pop();
  return rows.length === lines.length ? rows : null;
}

/** Tokenized rows for `lines`, `null` until (and unless) they are ready. */
export function useTokenizedLines(lines: readonly string[], language: string | undefined): string[] | null {
  const key = language ? `${language}\u0000${lines.join("\n")}` : "";
  const [state, setState] = useState<{ key: string; rows: string[] | null }>({ key: "", rows: null });
  useEffect(() => {
    if (!language || lines.length === 0) return;
    let live = true;
    void tokenizeLines(lines, language).then((rows) => {
      if (live) setState({ key, rows });
    });
    return () => {
      live = false;
    };
    // `key` is the whole input; `lines` is a fresh array per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see the line above
  }, [key]);
  return state.key === key ? state.rows : null;
}
