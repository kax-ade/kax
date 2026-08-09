import type { Plugin } from "vite";

/**
 * Ship KaTeX's **woff2** fonts and nothing else.
 *
 * `katex.min.css` declares every family three times over - woff2, woff and truetype - which is
 * 60 files and 1.2 MB of the bundle budget for a feature most documents never load. Only the first
 * is ever fetched: every browser this app runs in (a Tauri WebView2/WKWebView, and Chromium under
 * Playwright) supports woff2, so the other two exist for browsers that cannot run the rest of the
 * app either. Dropping them at the source is worth 0.86 MiB measured.
 *
 * `enforce: "pre"` so this rewrites the stylesheet **before** Vite's CSS pipeline resolves its
 * `url()` references and emits an asset for each one. Unit-tested against the real file in
 * `src/components/markdown/katexFonts.test.ts`, because a silent no-op here looks exactly like a build
 * that was always this size.
 */
export const katexWoff2Only: Plugin = {
  name: "katex-woff2-only",
  enforce: "pre",
  transform(code, id) {
    if (!/node_modules[/\\]katex[/\\]dist[/\\]katex(\.min)?\.css$/.test(id.split("?")[0]!)) return undefined;
    // `\.woff\)` cannot match `.woff2)`, so the surviving source stays the first in the list.
    return { code: code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, ""), map: null };
  },
};

/**
 * KaTeX's smallest font is 3.6 KB, under Vite's 4 KB inline threshold, so it would be base64'd
 * into the stylesheet while its nineteen siblings became files - one font loading differently from
 * the rest for no reason a reader could guess. Fonts are always files.
 */
export function assetsInlineLimit(file: string): boolean | undefined {
  return /KaTeX_[\w-]+\.woff2$/.test(file) ? false : undefined;
}
