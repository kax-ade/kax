/**
 * The palette's alpha modifiers, asserted against **compiled CSS**.
 *
 * This exists because the defect it guards was invisible to every other kind of test. The theme
 * tokens are bare `var(--x)` values, Tailwind 3 resolves `bg-accent/60` by parsing the token and
 * re-emitting it with an alpha channel, and it cannot parse a `var()` - so for the whole life of
 * this project **every alpha modifier compiled to nothing**. Not a wrong colour: no rule, no
 * selector, no warning. A unit test on a component still saw `hover:bg-accent/60` in its
 * `className`; a screenshot of an unhovered row looked correct; the class simply did not exist in
 * `dist/assets/*.css`. It was found and documented locally four separate times and worked around
 * each time. See `tailwind.config.js` for the fix.
 *
 * So the assertion has to be made where the evidence is: the real config, through the real PostCSS
 * pipeline, over the real source tree, and then look for the rules.
 *
 * Two halves, and both are needed:
 *
 * 1. **Every alpha modifier that appears in the source emits a declaration carrying that alpha.**
 *    The expectation list is *derived from the source*, so a call site added tomorrow is covered
 *    without editing this file - which is the property the previous four discoveries lacked.
 * 2. **A utility with no modifier still emits the plain token.** The easy way to make (1) pass is to
 *    put `color-mix()` in every colour declaration in the bundle, which would make the whole palette
 *    depend on a function it does not otherwise need. This half forbids that.
 */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { Declaration, Plugin, Root, Rule } from "postcss";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

/** A palette token as Tailwind now stores it: a function of the alpha Tailwind wants. */
type TokenValue = (options?: { opacityValue?: string | number }) => string;

/**
 * Tailwind's own config loader, not `import()`.
 *
 * `tailwind.config.js` is ESM by `package.json` type but calls `require()` for its plugin, which is
 * exactly the mix Tailwind's jiti-based loader is built for and a plain `import()` is not. Loading
 * the file rather than re-declaring the tokens here is the whole point: this test has to fail when
 * *that* file regresses.
 */
function loadTailwindConfig(): Record<string, unknown> {
  const { loadConfig } = require("tailwindcss/lib/lib/load-config") as {
    loadConfig: (path: string) => Record<string, unknown>;
  };
  return loadConfig(resolve(process.cwd(), "tailwind.config.js"));
}

/**
 * The palette tokens as `{ name: "accent-foreground", cssVar: "var(--accent-foreground)" }`.
 *
 * `cssVar` comes from *calling* the token, which is how Tailwind gets it too, so the expected
 * declaration below is built the same way the real one is. That does **not** on its own prove a
 * token points at the right custom property - it is the config checking itself - which is what
 * `EXPECTED_TOKENS` is for.
 *
 * A plain string is read as itself rather than rejected, on purpose: reverting a token to
 * `"var(--accent)"` is precisely the regression this file exists to catch, and it should be caught
 * by the *compiled CSS* going missing - a diagnosis anyone can act on - rather than by this loader
 * throwing before a single rule has been compiled.
 */
function paletteTokens(config: Record<string, unknown>): { name: string; cssVar: string }[] {
  const colors = (config.theme as { extend?: { colors?: Record<string, unknown> } } | undefined)?.extend?.colors;
  if (!colors) throw new Error("tailwind.config.js has no theme.extend.colors");
  const out: { name: string; cssVar: string }[] = [];
  const add = (name: string, value: unknown) => {
    out.push({ name, cssVar: typeof value === "function" ? (value as TokenValue)() : String(value) });
  };
  for (const [name, value] of Object.entries(colors)) {
    // A token is either a value (`border`) or a group with a `DEFAULT` and suffixes
    // (`accent` / `accent-foreground`). A function *is* a value - that is what a token now is.
    if (typeof value === "object" && value !== null) {
      for (const [key, nested] of Object.entries(value)) add(key === "DEFAULT" ? name : `${name}-${key}`, nested);
    } else {
      add(name, value);
    }
  }
  return out;
}

/**
 * The palette, written out - `name` -> the custom property it must resolve to.
 *
 * Spelled here rather than read out of the config, which is the only way this file can catch two
 * failures it otherwise could not, because the config would be marking its own work:
 *
 * - a token wired to the **wrong** property (`accent: paletteToken("--muted")` reads perfectly);
 * - a token **deleted**, which would drop it from the regex alternation below, so its still-present
 *   call sites would silently stop being checked at all.
 *
 * Adding a colour to the palette therefore means adding a line here. That is the intended cost: a
 * palette is an inventory, and this is the inventory.
 */
const EXPECTED_TOKENS: Record<string, string> = {
  background: "--background",
  foreground: "--foreground",
  card: "--card",
  "card-foreground": "--card-foreground",
  popover: "--popover",
  "popover-foreground": "--popover-foreground",
  primary: "--primary",
  "primary-foreground": "--primary-foreground",
  secondary: "--secondary",
  "secondary-foreground": "--secondary-foreground",
  muted: "--muted",
  "muted-foreground": "--muted-foreground",
  accent: "--accent",
  "accent-foreground": "--accent-foreground",
  destructive: "--destructive",
  "destructive-foreground": "--destructive-foreground",
  border: "--border",
  // The seam under a piece of chrome, and not a synonym for `border`: it is a low-alpha wash of
  // the foreground rather than an opaque colour, which is why `theme/resolve.ts` leaves it to
  // `styles.css`. See the note beside the `.dark` declaration there.
  divider: "--divider",
  input: "--input",
  ring: "--ring",
  // The two that do not follow the convention, because `styles.css` names them for what they mean
  // rather than for the Tailwind utility.
  ok: "--color-ok",
  warn: "--color-warn",
};

/** The colour utilities that take a `/alpha` modifier, longest-first so `bg` cannot shadow nothing. */
const COLOR_UTILITIES = [
  "bg", "text", "border", "ring", "divide", "outline", "from", "via", "to",
  "fill", "stroke", "placeholder", "caret", "accent", "decoration", "shadow",
];

interface AlphaUse {
  /** The full class as written, e.g. `hover:bg-accent/60`. */
  className: string;
  /** The palette token it names, e.g. `accent`. */
  token: string;
  /** The modifier, 0..100. */
  alpha: number;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * Every `<utility>-<token>/<alpha>` class written anywhere in the source.
 *
 * Comments count, deliberately: Tailwind's extractor scans raw text and cannot tell a comment from
 * a `className`, so a class named in a comment is compiled like any other. Matching what the
 * extractor matches is what keeps this list honest - and this file's own doc comment is excluded by
 * scanning `.ts`/`.tsx` under `src` minus itself, since the canaries below would otherwise be found
 * twice over.
 *
 * Both spellings of a modifier: `/60` off Tailwind's opacity scale, and the arbitrary `/[0.08]`,
 * which reaches a different code path in Tailwind (`unwrapArbitraryModifier`) and would otherwise be
 * an unwatched hole - `ChatList` uses it for the alphas the workbench calibrated, which are not on
 * the scale.
 */
function alphaModifiersInSource(): AlphaUse[] {
  // The **same** exclusion the config's content globs use, and it has to stay the same: a class named
  // only in a test file is not compiled, so scanning test files here would demand a rule Tailwind was
  // never asked to emit and fail for a reason that has nothing to do with the app.
  const files = sourceFiles(resolve(process.cwd(), "src")).filter((path) => !/\.test\.tsx?$/.test(path));
  if (files.length === 0) throw new Error("found no source files to scan");
  // Longest token first, so `accent-foreground` is not matched as `accent` with a stray suffix. Names
  // come from `EXPECTED_TOKENS`, **not** from the config: a token deleted from the config would
  // otherwise drop out of this alternation and take its own call sites out of the checked set with it.
  const names = Object.keys(EXPECTED_TOKENS).sort((a, b) => b.length - a.length).join("|");
  const pattern = new RegExp(
    String.raw`(?<![\w:./-])(?:[a-z][a-z0-9-]*:)*(${COLOR_UTILITIES.join("|")})-(${names})`
      + String.raw`\/(\d{1,3}|\[\d*\.?\d+%?\])(?![\w./-])`,
    "g",
  );
  const found = new Map<string, AlphaUse>();
  for (const file of files) {
    for (const match of readFileSync(file, "utf8").matchAll(pattern)) {
      const raw = match[3]!;
      // `/60` is a *percentage* off Tailwind's opacity scale; `/[0.08]` is the alpha itself and
      // `/[8%]` is a percentage again. All three end up as the percentage the mix is emitted with.
      const inner = raw.startsWith("[") ? raw.slice(1, -1) : undefined;
      const alpha = inner === undefined
        ? Number(raw)
        : inner.endsWith("%") ? Number(inner.slice(0, -1)) : Number(inner) * 100;
      found.set(match[0], { className: match[0], token: match[2]!, alpha });
    }
  }
  return [...found.values()].sort((a, b) => a.className.localeCompare(b.className));
}

/**
 * `.hover\:bg-accent\/60:hover` -> the class it is for, `hover:bg-accent/60`.
 *
 * Only the selector's **subject** - its last compound - counts. `.bg-primary .chip` styles `.chip`,
 * not `.bg-primary`, and crediting the ancestor would file an arbitrary variant's declarations
 * (`[.bg-primary_&]:bg-primary-foreground/15`, #1025) under a utility they never touch.
 */
function classesOf(selector: string): string[] {
  let depth = 0;
  let subject = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i]!;
    if (c === "\\") i++;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && (c === " " || c === ">" || c === "+" || c === "~")) subject = i + 1;
  }
  return [...selector.slice(subject).matchAll(/\.((?:\\.|[a-zA-Z0-9_-])+)/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
}

/**
 * Compile `@tailwind utilities` exactly as the build does, and index the result by class name.
 *
 * `classes` replaces the config's content globs with a literal list, for probing utilities that are
 * *not* written anywhere in the app - a class only this file names would otherwise have to be added
 * to `src`, where Tailwind's extractor would find it and ship a rule for it.
 */
async function compileUtilities(
  config: Record<string, unknown>,
  classes?: string[],
): Promise<Map<string, string[]>> {
  // `postcss` is callable but its type declaration is namespace-shaped under CJS interop, so the
  // call signature has to be named here; it is the same function the PostCSS CLI uses.
  const postcss = require("postcss") as (plugins: Plugin[]) => {
    process: (css: string, options: { from: undefined }) => Promise<{ root: Root }>;
  };
  const tailwind = require("tailwindcss") as (cfg: unknown) => Plugin;
  const used = classes ? { ...config, content: [{ raw: classes.join(" "), extension: "html" }] } : config;
  const result = await postcss([tailwind(used)]).process("@tailwind utilities;", { from: undefined });
  const byClass = new Map<string, string[]>();
  result.root.walkRules((rule: Rule) => {
    const declarations = (rule.nodes ?? [])
      .filter((node): node is Declaration => node.type === "decl")
      .map((decl) => `${decl.prop}: ${decl.value}`);
    for (const selector of rule.selectors) {
      for (const name of classesOf(selector)) {
        byClass.set(name, [...(byClass.get(name) ?? []), ...declarations]);
      }
    }
  });
  return byClass;
}

const config = loadTailwindConfig();
const tokens = paletteTokens(config);
const cssVarOf = new Map(tokens.map((token) => [token.name, token.cssVar]));
const used = alphaModifiersInSource();
const compiled = await compileUtilities(config);

/** Modifier spellings no call site uses yet, compiled off a literal list rather than off `src`. */
const PROBES = [
  "bg-accent/[50%]",
  "bg-accent/[var(--probe-alpha)]",
  "bg-accent/0",
  "bg-accent/100",
  "bg-accent",
  "bg-opacity-50",
];
const probed = await compileUtilities(config, PROBES);

describe("palette alpha modifiers compile to real declarations", () => {
  /**
   * Four of the sites the defect report named, so deleting every call site cannot make this file
   * pass vacuously. Two of them were the *only* hover feedback their control had.
   */
  const CANARIES = [
    "hover:bg-primary/90",
    "bg-destructive/10",
    // Was `border-destructive/50`, which no longer exists: the app draws no borders, so the failure
    // notices carry their alarm as a fill. `bg-primary/25` replaces it as the canary because it is
    // the same *kind* of site - a translucent token that is the only thing marking a state - and it
    // is now load-bearing in the way the border was: it is the whole difference between another
    // person's turn in a transcript and the agent's.
    "bg-primary/25",
    // The arbitrary-modifier path, which Tailwind resolves through different code. `ChatList`'s two
    // list washes are the only users, and they are the app's *most* load-bearing alpha values - the
    // only feedback a chat row has that the pointer is on it or that it is the open session.
    "hover:bg-foreground/[0.08]",
    "bg-foreground/[0.16]",
  ];

  it("wires every palette token to the custom property it is named for", () => {
    // Both directions. Without the second, deleting a token would make this file quietly stop
    // checking that token's call sites rather than fail.
    expect([...cssVarOf.keys()].sort()).toEqual(Object.keys(EXPECTED_TOKENS).sort());
    for (const [name, property] of Object.entries(EXPECTED_TOKENS)) {
      expect(cssVarOf.get(name), `token ${name}`).toBe(`var(${property})`);
    }
  });

  /**
   * And that both palettes actually declare each of them.
   *
   * A token wired in the config but missing from one of the two blocks compiles to a perfectly valid
   * `var(--x)` with nothing behind it, which CSS resolves to *nothing* - the declaration is dropped
   * and the element keeps whatever it would have had. That is the same silent shape as the alpha
   * defect this file was written for: the class is in the `className`, the rule is in the bundle, and
   * the pixel is unchanged. `--divider` is why this is here - a seam that exists in light mode and
   * vanishes in dark is a worse bug than one that never worked.
   */
  it("declares every one of them in both palettes", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
    for (const mode of ["light", "dark"] as const) {
      // Only the *first* `:root` / `.dark` rule: later ones in the file set unrelated things.
      // Non-greedy to the first closing brace at the start of a line. Mirrors `theme/resolve.test.ts`.
      const selector = mode === "dark" ? String.raw`\.dark` : ":root";
      const block = new RegExp(String.raw`^\s*${selector}\s*\{([\s\S]*?)^\s*\}`, "m").exec(css);
      expect(block, `styles.css has no ${mode} block`).not.toBeNull();
      const declared = new Set([...block![1]!.matchAll(/(--[a-z-]+)\s*:/g)].map(([, name]) => name!));
      for (const property of Object.values(EXPECTED_TOKENS)) {
        expect(declared.has(property), `${mode} declares ${property}`).toBe(true);
      }
    }
  });

  /**
   * The modifier spellings Tailwind resolves through paths no call site exercises. They are here
   * because the failure they would have is *silent*: a class that compiles to the bare token looks
   * exactly like a class that worked, which is the whole shape of the original defect.
   */
  it("handles every spelling of an alpha Tailwind can hand it", () => {
    // A percentage alpha, which CSS accepts and Tailwind passes through verbatim.
    expect(probed.get("bg-accent/[50%]")).toContain(
      "background-color: color-mix(in srgb, var(--accent) 50%, transparent)",
    );
    // A value that is not a number at all: wrapped rather than dropped.
    expect(probed.get("bg-accent/[var(--probe-alpha)]")).toContain(
      "background-color: color-mix(in srgb, var(--accent) calc(var(--probe-alpha) * 100%), transparent)",
    );
    // Fully transparent, which is also what a gradient's implicit stop asks for.
    expect(probed.get("bg-accent/0")).toContain(
      "background-color: color-mix(in srgb, var(--accent) 0%, transparent)",
    );
    // `/100` is the colour itself; emitting a 100% mix would make every opaque use depend on
    // `color-mix()` for nothing.
    expect(probed.get("bg-accent/100")).toContain("background-color: var(--accent)");
    /**
     * `bg-opacity-50` is **deliberately** inert on these tokens, and this records that rather than
     * leaving it to be discovered. Tailwind's legacy path would need `--tw-bg-opacity` honoured
     * inside the mix, which would put a `color-mix()` in every colour declaration in the bundle. It
     * never worked on a `var()` token either, so nothing regressed - but a future author reaching
     * for it deserves to find this line.
     */
    expect(probed.get("bg-accent")).toContain("background-color: var(--accent)");
    expect(probed.get("bg-opacity-50")).toContain("--tw-bg-opacity: 0.5");
  });

  it("finds the known call sites in the source", () => {
    const names = used.map((use) => use.className);
    for (const canary of CANARIES) expect(names).toContain(canary);
  });

  it("emits a rule for every one of them", () => {
    // Reported as a list rather than one class at a time: the whole point is that these vanish in
    // bulk, and a diagnostic naming one of sixteen sends the reader looking at that one.
    const missing = used.filter((use) => (compiled.get(use.className) ?? []).length === 0).map((u) => u.className);
    expect(missing, `alpha modifiers that compiled to no rule at all: ${missing.join(", ")}`).toEqual([]);
  });

  it("gives every one of them a colour that carries the alpha", () => {
    const wrong: string[] = [];
    for (const { className, token, alpha } of used) {
      // The alpha has to be *in* the value against *this* token's custom property. A bare
      // `var(--accent)` would mean the modifier was silently ignored - the same defect wearing a rule.
      const wanted = `color-mix(in srgb, ${cssVarOf.get(token)} ${alpha}%, transparent)`;
      const declarations = compiled.get(className) ?? [];
      if (!declarations.some((decl) => decl.endsWith(wanted))) {
        wrong.push(`${className}: wanted "${wanted}", got ${declarations.join("; ") || "(no rule at all)"}`);
      }
    }
    expect(wrong, wrong.join("\n")).toEqual([]);
  });

  it("leaves an unmodified utility as the bare token", () => {
    // `color-mix()` is for the alpha path only. If it leaked into these, the whole palette would
    // depend on it - and an engine without it would lose every colour, not just a hover state.
    expect(compiled.get("bg-accent")).toContain("background-color: var(--accent)");
    expect(compiled.get("text-foreground")).toContain("color: var(--foreground)");
    expect(compiled.get("border-border")).toContain("border-color: var(--border)");
    for (const name of ["bg-accent", "text-foreground", "border-border", "bg-primary", "text-destructive"]) {
      for (const decl of compiled.get(name) ?? []) expect(decl).not.toContain("color-mix");
    }
  });
});

/**
 * Which `@media` queries a class is compiled inside, if any.
 *
 * `compileUtilities` above indexes declarations by class and throws the at-rule context away, which
 * is the whole of the claim for a variant: `any-pointer-coarse:opacity-100` and `opacity-100` emit the
 * *identical* declaration, and the only thing that distinguishes them is the query wrapped around it.
 */
async function mediaQueriesFor(config: Record<string, unknown>, className: string): Promise<string[]> {
  const postcss = require("postcss") as (plugins: Plugin[]) => {
    process: (css: string, options: { from: undefined }) => Promise<{ root: Root }>;
  };
  const tailwind = require("tailwindcss") as (cfg: unknown) => Plugin;
  const cfg = { ...config, content: [{ raw: className, extension: "html" }] };
  const result = await postcss([tailwind(cfg)]).process("@tailwind utilities;", { from: undefined });
  const queries: string[] = [];
  result.root.walkAtRules("media", (at) => {
    let carriesIt = false;
    at.walkRules((rule: Rule) => {
      if (rule.selectors.some((selector) => classesOf(selector).includes(className))) carriesIt = true;
    });
    if (carriesIt) queries.push(at.params);
  });
  return queries;
}

/**
 * The `any-pointer-coarse:` variant, asserted here for exactly the reason the rest of this file exists.
 *
 * It is a **custom variant** (Tailwind 4 ships one, Tailwind 3 does not), registered by a plugin in
 * `tailwind.config.js`. An unregistered variant is not an error: Tailwind treats
 * `any-pointer-coarse:opacity-100` as a class it does not recognise and emits **no rule at all** -- the
 * same silent no-op that hid the alpha-modifier defect above for the life of the project, and it
 * would land in the same place, a `className` string that looks right in every unit test and every
 * screenshot taken on a mouse.
 *
 * It was added for the touch half of the machine row's `⋯`, which is gone (design 2026-08-30) --
 * that row's settings are reached from the machine's name now, which needs no reveal. **Nothing in
 * the tree uses the variant today**, and it is kept rather than deleted because the pattern it
 * serves has not gone anywhere: the chat row's own `...` is `opacity-0` behind `group-hover`, which
 * never fires on a touch device, so it is permanently invisible and permanently tappable there for
 * exactly the reason #529 described on the machine row.
 *
 * So this is a guard on a capability rather than on a caller, and it is worth its three cases for
 * the same reason it always was: Tailwind 3 treats an unregistered `any-pointer-coarse:` prefix as a
 * class it does not recognise and emits no rule, so the failure mode is a `className` that looks
 * right in every unit test and every screenshot taken on a mouse.
 */
describe("the any-pointer-coarse variant compiles to a real media query", () => {
  it("wraps its utility in (any-pointer: coarse)", async () => {
    const queries = await mediaQueriesFor(config, "any-pointer-coarse:opacity-100");
    expect(queries, "any-pointer-coarse:opacity-100 compiled to no media query at all").not.toEqual([]);
    expect(queries.some((query) => /\(\s*any-pointer\s*:\s*coarse\s*\)/.test(query)), queries.join("; ")).toBe(true);
  });

  it("still emits the declaration the variant is modifying", async () => {
    const compiledProbe = await compileUtilities(config, ["any-pointer-coarse:opacity-100"]);
    expect(compiledProbe.get("any-pointer-coarse:opacity-100")).toContain("opacity: 1");
  });

  /* The control: the same utility unprefixed must *not* be behind a query, or the assertion above
     would pass on a build where everything had been wrapped. */
  it("leaves the unprefixed utility unconditional", async () => {
    expect(await mediaQueriesFor(config, "opacity-100")).toEqual([]);
  });
});
