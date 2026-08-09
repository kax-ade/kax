// @vitest-environment node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { katexWoff2Only } from "../../../vite.katex.js";

/**
 * The build-side half of §7: woff2 fonts only.
 *
 * Asserted against the real stylesheet rather than a fixture, because the thing that would break
 * this is KaTeX changing the shape of its `@font-face` blocks - and a fixture would keep passing
 * while the build silently emitted 60 files again.
 */
describe("the katex stylesheet, as the build rewrites it", () => {
  const require_ = createRequire(import.meta.url);
  const cssPath = require_.resolve("katex/dist/katex.min.css");
  const css = readFileSync(cssPath, "utf8");

  /** The plugin's hook, called the way Rollup calls it. */
  const transform = katexWoff2Only.transform as (
    this: never,
    code: string,
    id: string,
  ) => { code: string } | undefined;

  function rewrite(): string {
    const result = transform.call({} as never, css, cssPath.replace(/\\/g, "/"));
    if (!result) throw new Error("the plugin declined the real katex stylesheet");
    return result.code;
  }

  it("starts from a stylesheet that really does declare three formats", () => {
    expect(css).toMatch(/\.woff2\)\s*format\("woff2"\)/);
    expect(css).toMatch(/\.woff\)\s*format\("woff"\)/);
    expect(css).toMatch(/\.ttf\)\s*format\("truetype"\)/);
  });

  it("drops woff and truetype and keeps every woff2", () => {
    const out = rewrite();
    expect(out).not.toMatch(/\.woff\)/);
    expect(out).not.toMatch(/\.ttf\)/);
    const before = css.match(/\.woff2\)/g)?.length ?? 0;
    expect(out.match(/\.woff2\)/g)?.length).toBe(before);
    expect(before).toBeGreaterThan(15);
    // Every family still has a source, so nothing falls back to a system font.
    expect(out.match(/@font-face/g)?.length).toBe(css.match(/@font-face/g)?.length);
    expect(out).not.toMatch(/src:\s*}/);
  });

  it("touches nothing else", () => {
    expect(transform.call({} as never, css, "/src/styles.css")).toBeUndefined();
    expect(transform.call({} as never, css, "/node_modules/other/dist/katex.min.css")).toBeUndefined();
  });
});
