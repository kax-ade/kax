/**
 * The guard that keeps the design tokens the only source of type size and colour.
 *
 * Before it existed the app had 184 arbitrary pixel font sizes (five of them, 8px to 12px) and 28
 * raw Tailwind palette classes (`emerald-500`, `amber-600`, `zinc-200`...) that no theme could
 * reach: a user who picked a palette got that palette everywhere except the status dots, the diff
 * letters and the plugin store's buttons. Each one was reasonable where it was written. This test
 * is what stops the next one. The rules, and what to write instead, are in docs/design-system.md.
 *
 * Scans the same files Tailwind's `content` globs do - every `.ts`/`.tsx` under `src` except tests -
 * and scans raw text, comments included, because Tailwind's extractor does too: a class named in a
 * comment is compiled into the shipped stylesheet like any other.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

interface Hit {
  file: string;
  line: number;
  text: string;
}

function scan(pattern: RegExp, allow: ReadonlySet<string> = new Set()): Hit[] {
  const files = sourceFiles(SRC);
  if (files.length === 0) throw new Error("found no source files to scan");
  const hits: Hit[] = [];
  for (const path of files) {
    const file = relative(SRC, path).split("\\").join("/");
    if (allow.has(file)) continue;
    readFileSync(path, "utf8").split("\n").forEach((text, index) => {
      for (const match of text.matchAll(pattern)) hits.push({ file, line: index + 1, text: match[0] });
    });
  }
  return hits;
}

/** As {@link scan}, but across whole files, for patterns whose match spans lines. */
function scanFiles(pattern: RegExp): Hit[] {
  const hits: Hit[] = [];
  for (const path of sourceFiles(SRC)) {
    const file = relative(SRC, path).split("\\").join("/");
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(pattern)) {
      const line = text.slice(0, match.index).split("\n").length;
      hits.push({ file, line, text: match[0].replace(/\s+/g, " ").slice(0, 120) });
    }
  }
  return hits;
}

/** A `DialogTitle` whose literal `className` sets a size below the primitive's. Any attribute order. */
const RESIZED_TITLE = /<DialogTitle\b[^>]*?\bclassName="(?=[^"]*\btext-(?:2xs|xs|sm|base)\b)[^"]*"/g;
/** A menu or select label that sets its own size and weight, without opting out of the caps. */
const RESTYLED_LABEL =
  /<(?:DropdownMenuLabel|SelectLabel)\b[^>]*?\bclassName="(?=[^"]*\btext-(?:2xs|xs|sm)\b)(?=[^"]*\bfont-(?:medium|semibold|bold)\b)(?![^"]*\bnormal-case\b)[^"]*"/g;

/** A partial opacity on hover, which fades the text inside the control. */
const HOVER_FADE = /(?<![\w-])(?:(?:group|peer)-)?hover(?:\/[\w-]+)?:!?opacity-(?:(?!0\b|100\b)\d+\b|\[[^\]]+\])/g;

const report = (hits: Hit[]) => hits.map((hit) => `${hit.file}:${hit.line}  ${hit.text}`).join("\n");

/**
 * A font size in absolute units written as an arbitrary value, in each spelling Tailwind accepts:
 * `text-[10px]`, the type-hinted `text-[length:10px]`, and the arbitrary property
 * `[font-size:10px]`. `em` is allowed: it is how Markdown sizes inline code and footnotes *relative
 * to the text around them*, which no fixed token can do.
 */
const ARBITRARY_FONT_SIZE =
  /(?<![\w-])(?:text-\[(?:length:)?|\[font-size:)\d*\.?\d+(?:px|rem|pt)\]/g;

/** Tailwind's built-in colour families, which bypass every theme. */
const PALETTE =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const COLOR_UTILITY =
  "bg|text|border(?:-[xytrblse])?|ring|ring-offset|outline|fill|stroke|from|via|to|divide|decoration|shadow|caret|accent|placeholder";
const RAW_PALETTE = new RegExp(String.raw`(?<![\w-])(?:${COLOR_UTILITY})-(?:${PALETTE})-\d{2,3}\b`, "g");

/**
 * A hex colour written straight into a class: `bg-[#1769aa]`, the type-hinted `text-[color:#fff]`,
 * and the arbitrary property `[color:#fff]`.
 */
const ARBITRARY_HEX = /(?<![\w-])(?:[a-z-]+-\[(?:color:)?|\[[a-z-]+:)#[0-9a-fA-F]{3,8}\]/g;

/**
 * Where a fixed palette is the point rather than the defect. Each of these is a colour that must
 * *not* follow the theme, and says so at the definition.
 */
const IDENTITY_PALETTES = new Set([
  // One colour per person, stable across themes so a face is recognisable wherever it appears.
  "components/Avatar.tsx",
  // A plugin's own icon gradient, named in its manifest. Recolouring it per theme would make a
  // plugin look different on every machine.
  "components/pluginIcon.tsx",
]);

describe("design tokens are the only source of type size and colour", () => {
  it("has no arbitrary pixel or rem font sizes (use text-2xs, text-xs, text-sm...)", () => {
    expect(report(scan(ARBITRARY_FONT_SIZE))).toBe("");
  });

  it("has no raw Tailwind palette colours outside the identity palettes (use ok, warn, destructive, primary...)", () => {
    expect(report(scan(RAW_PALETTE, IDENTITY_PALETTES))).toBe("");
  });

  it("has no hex colours written into a utility class", () => {
    expect(report(scan(ARBITRARY_HEX))).toBe("");
  });

  // The heading primitives carry the scale; a call site that restyles one is the drift this file
  // exists to stop. Ten dialogs had shrunk their title to body size, and the menu labels were
  // hand-writing four spellings of the eyebrow. Layout classes are still welcome on both, and so is
  // a label that opts *out* of the caps (`normal-case`), which a sentence or a machine name needs.
  // Whole-file, because a JSX opening tag spans lines. A class computed in an expression is out of
  // this net's reach; that is the limit of a textual guard, and the recipes are the answer to it.
  it("does not resize a dialog title or restyle a menu or select label's type", () => {
    expect(report(scanFiles(RESIZED_TITLE))).toBe("");
    expect(report(scanFiles(RESTYLED_LABEL))).toBe("");
  });

  // Fading a control on hover fades its text with it: a muted count or a destructive "failed" drops
  // below contrast. Hover is a fill (`hover:bg-accent/60`, as menu rows are) or an underline.
  // Revealing a hidden control (`hover:opacity-100`) or hiding one (`hover:opacity-0`) is not a fade.
  it("does not fade a control's text on hover", () => {
    expect(report(scan(HOVER_FADE))).toBe("");
  });

  // The patterns are the guard; a pattern that matches nothing guards nothing. Each is pinned
  // against the spellings it exists to catch, and against the ones it must leave alone.
  it("recognises what it is meant to catch", () => {
    const all = (pattern: RegExp, text: string) => [...text.matchAll(pattern)].map((m) => m[0]);
    expect(all(HOVER_FADE, `"hover:opacity-80 group-hover:opacity-50 hover:opacity-100 hover:opacity-0 opacity-80"`)).toEqual([
      "hover:opacity-80",
      "group-hover:opacity-50",
    ]);
    expect(all(HOVER_FADE, `"hover:!opacity-80 group-hover/row:opacity-70 peer-hover:opacity-60 hover:opacity-[0.8] group-hover/row:opacity-100"`)).toEqual([
      "hover:!opacity-80",
      "group-hover/row:opacity-70",
      "peer-hover:opacity-60",
      "hover:opacity-[0.8]",
    ]);
    expect(all(ARBITRARY_FONT_SIZE, `"text-[10px] md:text-[0.8rem] text-[11.5px]"`)).toEqual([
      "text-[10px]",
      "text-[0.8rem]",
      "text-[11.5px]",
    ]);
    expect(all(ARBITRARY_FONT_SIZE, `"text-[length:10px] [font-size:12px]"`)).toEqual([
      "text-[length:10px]",
      "[font-size:12px]",
    ]);
    expect(all(ARBITRARY_FONT_SIZE, `"text-[0.85em] text-xs text-2xs [font-size:0.9em]"`)).toEqual([]);
    expect(all(RAW_PALETTE, `"bg-emerald-500 dark:text-amber-400 ring-zinc-200/50"`)).toEqual([
      "bg-emerald-500",
      "text-amber-400",
      "ring-zinc-200",
    ]);
    expect(all(RAW_PALETTE, `"border-t-red-500 border-x-emerald-600"`)).toEqual([
      "border-t-red-500",
      "border-x-emerald-600",
    ]);
    expect(all(RAW_PALETTE, `"bg-ok text-warn ring-primary bg-black/80 border-t-border"`)).toEqual([]);
    expect(all(ARBITRARY_HEX, `"bg-[#1769aa] hover:text-[#fff] text-[color:#abc] [color:#123456]"`)).toEqual([
      "bg-[#1769aa]",
      "text-[#fff]",
      "text-[color:#abc]",
      "[color:#123456]",
    ]);
    expect(all(ARBITRARY_HEX, `"bg-[var(--primary)] text-[color:var(--x)]"`)).toEqual([]);
    expect(all(RESIZED_TITLE, `<DialogTitle\n  id="t"\n  className="px-1 text-sm">`)).toHaveLength(1);
    expect(all(RESIZED_TITLE, `<DialogTitle className="text-2xs">`)).toHaveLength(1);
    expect(all(RESIZED_TITLE, `<DialogTitle className="sr-only"> <DialogTitle>`)).toEqual([]);
    expect(all(RESTYLED_LABEL, `<SelectLabel className="font-semibold px-2 text-xs">`)).toHaveLength(1);
    expect(all(RESTYLED_LABEL, `<DropdownMenuLabel className="text-xs font-normal normal-case">`)).toEqual([]);
    expect(all(RESTYLED_LABEL, `<SelectLabel className="text-xs normal-case tracking-normal">`)).toEqual([]);
  });
});
