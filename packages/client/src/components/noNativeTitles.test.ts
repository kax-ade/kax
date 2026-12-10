/**
 * No native HTML `title` attributes anywhere in the UI.
 *
 * Native browser `title="..."` popups use inconsistent OS styling, delay unpredictably, ignore
 * keyboard focus, and cannot be hovered to read or copy. Every visible hover explanation in CADRE
 * uses `<Tooltip>` or `<FilePathTooltip>` (`components/ui/tooltip.tsx`), or is omitted if
 * redundant.
 *
 * Only `<iframe title="...">` is exempt because WCAG requires an accessible frame title and
 * browsers do not render a hover popup for it. Screen-reader `aria-label` / `aria-describedby`
 * attributes are unaffected (they are invisible to pointer hover).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SOURCE_ROOTS = [
  join(REPO_ROOT, "packages", "client", "src"),
  join(REPO_ROOT, "packages", "web", "src"),
  join(REPO_ROOT, "packages", "assistant-ui-base", "src"),
];

/** UI primitives that forward `title` straight onto an underlying DOM element. */
const DOM_PRIMITIVES = new Set([
  "Button",
  "PopoverTrigger",
  "SelectTrigger",
  "DropdownMenuTrigger",
  "DropdownMenuItem",
  "TabsTrigger",
  "DialogClose",
  "DialogPrimitive.Title",
  "DialogPrimitive.Close",
  "DialogPrimitive.Trigger",
]);

function* sourceFiles(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "scenarios" || name === "test-support" || name === "node_modules") continue;
      yield* sourceFiles(path);
    } else if (name.endsWith(".tsx") && !name.includes(".test.") && !name.includes(".spec.")) {
      yield path;
    }
  }
}

function isDomLikeTag(tag: string): boolean {
  if (tag === "iframe") return false;
  return /^[a-z]/.test(tag) || DOM_PRIMITIVES.has(tag);
}

function expressionContainsTitleProp(node: ts.Node): boolean {
  let found = false;
  const walk = (at: ts.Node) => {
    if (found) return;
    if (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at)) {
      if (at.name.getText() === "title") {
        found = true;
        return;
      }
    }
    ts.forEachChild(at, walk);
  };
  walk(node);
  return found;
}

function findNativeTitles(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const rel = relative(REPO_ROOT, filePath).replace(/\\/g, "/");
  const violations: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (isDomLikeTag(tag)) {
        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === "title") {
            const { line } = sf.getLineAndCharacterOfPosition(prop.getStart(sf));
            violations.push(`${rel}:${line + 1} <${tag} title=...>`);
          } else if (ts.isJsxSpreadAttribute(prop) && expressionContainsTitleProp(prop.expression)) {
            const { line } = sf.getLineAndCharacterOfPosition(prop.getStart(sf));
            violations.push(`${rel}:${line + 1} <${tag} {...title}>`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

describe("no native HTML title attributes", () => {
  it("uses <Tooltip>/<FilePathTooltip> instead of native HTML title= across UI packages", () => {
    const violations = SOURCE_ROOTS.flatMap((root) => [...sourceFiles(root)].flatMap(findNativeTitles));
    expect(violations).toEqual([]);
  });
});
