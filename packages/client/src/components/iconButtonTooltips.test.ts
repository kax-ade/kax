/**
 * Every icon-only button has a real tooltip (frameless design, 2026-10-27, §7).
 *
 * An icon says nothing until it is learned, and the only label most of these buttons had was an
 * `aria-label` - which a screen reader speaks and a sighted reader never sees - or a native `title`,
 * which waits a second and a half, is clipped by nothing but looks like nothing in this app either.
 * `components/ui/tooltip.tsx` is the one tooltip the app has, so this guard reads every component
 * and fails on a button that is drawn as an icon alone, names itself through `aria-label`, and is not
 * inside a `<Tooltip>`.
 *
 * It reads source rather than rendering, so it covers states no scenario reaches - a dialog's third
 * step, an error banner. The e2e twin (`e2e/icon-button-tooltips.spec.ts`) checks the rendered DOM,
 * which catches what this cannot see: a button built by a helper in another file. Neither proves
 * every runtime state is covered, and neither claims to.
 *
 * **Icon-only** means: no text child. A child that is an element, or an expression that only ever
 * yields elements (`{open ? <ChevronUp /> : <ChevronDown />}`), is an icon; text, or an expression
 * with no element in it (`{t("...")}`, `{children}`), is text and puts the button out of scope.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

/** Elements that render a clickable control and take an `aria-label`. */
const CONTROLS = new Set([
  "button", "Button", "DropdownMenuTrigger", "PopoverTrigger", "DialogClose",
  // assistant-ui's composer buttons render a <button> of their own.
  "ComposerPrimitive.Send", "ComposerPrimitive.Cancel", "ComposerPrimitive.AddAttachment",
  "ActionBarPrimitive.Copy", "ActionBarPrimitive.Edit", "ActionBarPrimitive.Reload",
]);

/**
 * Icon-only buttons that deliberately have no tooltip, each with the reason. `file:aria-label source`.
 */
const ALLOWLIST: Record<string, string> = {
  'components/ChatList.tsx:{t("session.chatList.projectsMenu")}': "Projects heading actions omit tooltips to keep the compact sidebar header uncluttered (commit 02a789e7d).",
  'components/ChatList.tsx:{t("session.chatList.addProjectAria")}': "Projects heading actions omit tooltips to keep the compact sidebar header uncluttered (commit 02a789e7d).",
  'components/SessionGroup.tsx:{t("session.chatList.projectMenuAria", { name: group.name })}': "Hovering project heading actions displays the project details card instead of a competing tooltip (commit 924b739ad, e2e/project-card-hover.spec.ts).",
  'components/SessionGroup.tsx:{t("session.chatList.openProjectFolders", { name: group.name })}': "Hovering project heading actions displays the project details card instead of a competing tooltip (commit 924b739ad, e2e/project-card-hover.spec.ts).",
  'components/SessionGroup.tsx:{t("session.chatList.newChatIn", { name: group.name })}': "Hovering project heading actions displays the project details card instead of a competing tooltip (commit 924b739ad, e2e/project-card-hover.spec.ts).",
};

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "ui" || name === "scenarios" || name === "test-support" || name === "node_modules") continue;
      yield* sourceFiles(path);
    } else if (name.endsWith(".tsx") && !name.includes(".test.") && !name.includes(".spec.")) {
      yield path;
    }
  }
}

function tagName(node: ts.JsxOpeningLikeElement): string {
  return node.tagName.getText();
}

function attribute(node: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);
}

/** Whether an expression can only ever produce elements (or nothing). */
function onlyElements(node: ts.Node): boolean {
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return true;
  if (ts.isParenthesizedExpression(node)) return onlyElements(node.expression);
  if (ts.isConditionalExpression(node)) return onlyElements(node.whenTrue) && onlyElements(node.whenFalse);
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) return onlyElements(node.right);
  if (node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(node) && node.text === "undefined") return true;
  return false;
}

function iconOnly(element: ts.JsxElement): boolean {
  let sawIcon = false;
  for (const child of element.children) {
    if (ts.isJsxText(child)) {
      if (child.text.trim() !== "") return false;
      continue;
    }
    if (ts.isJsxExpression(child)) {
      if (!child.expression) continue;
      if (!onlyElements(child.expression)) return false;
      sawIcon = true;
      continue;
    }
    // A picture is content, not an icon: a button that *is* an image is labelled by the image.
    const nested = ts.isJsxElement(child) ? child.openingElement : ts.isJsxSelfClosingElement(child) ? child : undefined;
    if (nested && ["img", "canvas", "video", "picture", "svg"].includes(tagName(nested))) return false;
    // A nested element: an icon, unless it holds text of its own (a <span>Label</span>).
    if (ts.isJsxElement(child) && !iconOnly(child) && child.children.some((c) => !ts.isJsxText(c) || c.text.trim() !== "")) return false;
    sawIcon = true;
  }
  return sawIcon;
}

function insideTooltip(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isJsxElement(at) && tagName(at.openingElement) === "Tooltip") return true;
  }
  return false;
}

/**
 * A close button: icon-only, drawn as lucide's `X`, and closing something - a dialog, a panel, a tab,
 * a hint. These are the one exception, the other way round (owner, 2026-10-28): an `x` needs no
 * explaining, and a tooltip that says "Close" over it is noise. They keep their `aria-label`.
 *
 * An `X` that *removes an item from a list* - an attachment, a search token, a staged folder - is not
 * one, and keeps its tooltip: its label says which item goes, which the glyph cannot.
 */
function closeButton(node: ts.JsxElement): boolean {
  const label = attribute(node.openingElement, "aria-label")?.initializer?.getText() ?? "";
  if (/remove|unstage/i.test(label)) return false;
  let found = false;
  const visit = (at: ts.Node) => {
    if (found) return;
    const opening = ts.isJsxElement(at) ? at.openingElement : ts.isJsxSelfClosingElement(at) ? at : undefined;
    if (opening && (tagName(opening) === "X" || tagName(opening) === "XIcon")) found = true;
    ts.forEachChild(at, visit);
  };
  node.children.forEach(visit);
  return found;
}

function controls(visitControl: (node: ts.JsxElement, label: ts.JsxAttribute, file: ts.SourceFile, path: string) => void): void {
  for (const path of sourceFiles(ROOT)) {
    const text = readFileSync(path, "utf8");
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isJsxElement(node) && CONTROLS.has(tagName(node.openingElement))) {
        const label = attribute(node.openingElement, "aria-label");
        if (label && iconOnly(node)) visitControl(node, label, file, path);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
}

function findTooltippedCloses(): string[] {
  const misses: string[] = [];
  controls((node, label, file, path) => {
    if (!closeButton(node) || !insideTooltip(node)) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    misses.push(`${relative(ROOT, path).replaceAll("\\", "/")}:${line} ${label.initializer?.getText() ?? ""}`);
  });
  return misses;
}

function findUntooltipped(): string[] {
  const misses: string[] = [];
  controls((node, label, file, path) => {
    if (insideTooltip(node) || closeButton(node)) return;
    const where = `${relative(ROOT, path).replaceAll("\\", "/")}:${label.initializer?.getText() ?? ""}`;
    if (where in ALLOWLIST) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    misses.push(`${relative(ROOT, path).replaceAll("\\", "/")}:${line} ${label.initializer?.getText() ?? ""}`);
  });
  return misses;
}

describe("icon-only buttons", () => {
  it("each sit inside a <Tooltip>", () => {
    expect(findUntooltipped()).toEqual([]);
  });

  it("except close buttons, which never do", () => {
    expect(findTooltippedCloses()).toEqual([]);
  });

  it("the allowlist names nothing that has since gained a tooltip or gone", () => {
    const stale = Object.keys(ALLOWLIST).filter((where) => {
      const [file] = where.split(":");
      try {
        return !readFileSync(join(ROOT, file!), "utf8").includes(where.slice(file!.length + 1));
      } catch {
        return true;
      }
    });
    expect(stale).toEqual([]);
  });
});
