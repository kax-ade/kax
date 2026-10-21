import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import postcss, { type Root } from "postcss";
import tailwind from "@tailwindcss/postcss";
import { describe, expect, it } from "vitest";

const config = (await import(pathToFileURL(resolve("tailwind.config.js")).href)).default;
const EXPECTED_TOKENS: Record<string, string> = {
  background: "--background", foreground: "--foreground", card: "--card", "card-foreground": "--card-foreground",
  popover: "--popover", "popover-foreground": "--popover-foreground", primary: "--primary", "primary-foreground": "--primary-foreground", "primary-ink": "--primary-ink",
  secondary: "--secondary", "secondary-foreground": "--secondary-foreground", muted: "--muted", "muted-foreground": "--muted-foreground",
  accent: "--accent", "accent-foreground": "--accent-foreground", destructive: "--destructive", "destructive-foreground": "--destructive-foreground",
  "row-hover": "--row-hover", "row-selected": "--row-selected", border: "--border", divider: "--divider", input: "--input", ring: "--ring", ok: "--color-ok", warn: "--color-warn",
};
function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : /(?<!\.test)\.tsx?$/.test(entry.name) ? [file] : [];
  });
}
function classesOf(selector: string) {
  const names = [...selector.matchAll(/\.((?:\\.|[a-zA-Z0-9_-])+)/g)].map((match) => match[1]!.replace(/\\(.)/g, "$1"));
  return names.filter((name) => !names.some((other) => other !== name && other.includes(`.${name}`)));
}
const names = Object.keys(EXPECTED_TOKENS).sort((a, b) => b.length - a.length).join("|");
const pattern = new RegExp(String.raw`(?<![\w:./-])(?:[a-z][a-z0-9-]*:)*(?:bg|text|border|ring|outline|divide|fill|stroke|from|via|to)-(${names})\/(\d{1,3}|\[\d*\.?\d+%?\])(?![\w./-])`, "g");
const uses = new Map<string, { token: string; alpha: number }>();
for (const file of sourceFiles(resolve("src"))) {
  for (const match of readFileSync(file, "utf8").matchAll(pattern)) {
    const raw = match[2]!;
    const inner = raw.startsWith("[") ? raw.slice(1, -1) : undefined;
    uses.set(match[0], { token: match[1]!, alpha: inner === undefined ? Number(raw) : inner.endsWith("%") ? Number(inner.slice(0, -1)) : Number(inner) * 100 });
  }
}

// Compile the actual stylesheet, config, and plugins with the production PostCSS pipeline.
async function compile(classes?: string[]) {
  let css = readFileSync(resolve("src/styles.css"), "utf8");
  if (classes) css = css.replace(/^@source .*;$/gm, "") + `\n@source inline("${classes.join(" ")}");`;
  return (await postcss([tailwind({ optimize: { minify: false } })]).process(css, { from: resolve("src/styles.css") })).root;
}
function declarations(root: Root) {
  const byClass = new Map<string, string[]>();
  root.walkRules((rule) => {
    const values = rule.nodes.filter((node) => node.type === "decl").map((node) => `${node.prop}: ${node.value}`);
    for (const selector of rule.selectors) for (const name of classesOf(selector)) byClass.set(name, [...byClass.get(name) ?? [], ...values]);
  });
  return byClass;
}
const compiled = declarations(await compile());
const probeRoot = await compile(["bg-accent/[50%]", "bg-accent/[var(--probe-alpha)]", "bg-accent/0", "bg-accent/100", "bg-accent", "any-pointer-coarse:opacity-100", "opacity-100"]);
const probes = declarations(probeRoot);

describe("runtime palette utilities", () => {
  it("wires the complete palette to its runtime custom properties", () => {
    const actual: Record<string, string> = {};
    for (const [name, value] of Object.entries(config.theme.extend.colors)) {
      if (typeof value === "string") actual[name] = value;
      else for (const [suffix, nested] of Object.entries(value as Record<string, string>)) actual[suffix === "DEFAULT" ? name : `${name}-${suffix}`] = nested;
    }
    expect(actual).toEqual(Object.fromEntries(Object.entries(EXPECTED_TOKENS).map(([name, property]) => [name, `var(${property})`])));
  });
  it("declares every token in both default palettes", () => {
    const css = readFileSync(resolve("src/styles.css"), "utf8");
    for (const selector of [":root", String.raw`\.dark`]) {
      const block = new RegExp(String.raw`^\s*${selector}\s*\{([\s\S]*?)^\s*\}`, "m").exec(css);
      expect(block).not.toBeNull();
      const declared = new Set([...block![1]!.matchAll(/(--[a-z-]+)\s*:/g)].map(([, name]) => name));
      for (const property of Object.values(EXPECTED_TOKENS)) expect(declared.has(property), property).toBe(true);
    }
  });
  it("covers the known hover and selection alpha uses", () => {
    for (const canary of ["hover:bg-primary/90", "bg-destructive/10", "bg-primary/25"]) expect(uses.has(canary), canary).toBe(true);
  });
  it("emits the intended alpha for every palette modifier used in the app", () => {
    const wrong: string[] = [];
    for (const [className, { token, alpha }] of uses) {
      const wanted = `color-mix(in oklab, var(${EXPECTED_TOKENS[token]}) ${alpha}%, transparent)`;
      if (!(compiled.get(className) ?? []).some((value) => value.endsWith(wanted))) wrong.push(`${className}: ${compiled.get(className)?.join("; ") ?? "no rule"}`);
    }
    expect(wrong).toEqual([]);
  });
  it("supports percentages, variables, and zero alpha", () => {
    expect(probes.get("bg-accent/[50%]")).toContain("background-color: color-mix(in oklab, var(--accent) 50%, transparent)");
    expect(probes.get("bg-accent/[var(--probe-alpha)]")?.some((value) => value.includes("color-mix") && value.includes("--probe-alpha"))).toBe(true);
    expect(probes.get("bg-accent/0")).toContain("background-color: color-mix(in oklab, var(--accent) 0%, transparent)");
    expect(probes.get("bg-accent/100")).toContain("background-color: var(--accent)");
  });
  it("leaves unmodified colors as the runtime token", () => {
    for (const [className, value] of [["bg-accent", "background-color: var(--accent)"], ["text-foreground", "color: var(--foreground)"], ["border-border", "border-color: var(--border)"]]) expect(compiled.get(className!)).toContain(value);
  });
});
describe("coarse pointer affordances", () => {
  it("emits a real any-pointer media query and its utility", () => {
    const queries: string[] = [];
    probeRoot.walkAtRules("media", (rule) => { rule.walkRules((child) => { if (classesOf(child.selector).includes("any-pointer-coarse:opacity-100")) queries.push(rule.params); }); });
    expect(queries.some((query) => /\(\s*any-pointer\s*:\s*coarse\s*\)/.test(query))).toBe(true);
    expect(probes.get("any-pointer-coarse:opacity-100")).toContain("opacity: 1");
  });
});
