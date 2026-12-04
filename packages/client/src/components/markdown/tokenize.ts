/**
 * Fenced-code syntax highlighting, through VS Code's own tokenizer.
 *
 * ## Why VS Code's and not a highlighter
 *
 * The workbench is already here, with its TextMate grammars, its themes and the `.mtk*` colour
 * rules the text editor paints with. `tokenizeToString` is the same function VS Code's own
 * extension editor uses to render a README's fenced blocks, so a fence in a `.md` tab is coloured
 * by the identical grammar and palette as the same code in the editor next to it. Shipping
 * Shiki/Prism instead would mean a second grammar set, a second theme mapping and a second
 * megabyte, to get a *worse* answer - two renderings of one language that disagree.
 *
 * ## Where the colours come from, and why that is not obvious
 *
 * `_tokenizeToString` emits `<span class="mtk7">`. Those classes are defined by a **global**
 * stylesheet: `textMateTokenizationFeatureImpl` builds `.mtk1 { color: … }` rules from the active
 * theme's colour map and writes them into a `createStyleSheet()` element in `<head>`, unscoped -
 * so the classes resolve anywhere in the document, not only inside `.monaco-editor`. That is the
 * assumption this whole feature rests on, it is not stated anywhere in the API, and it is asserted
 * on **computed colour** in `e2e/scenarios.spec.ts` rather than on class names, because a fence
 * full of correctly-classed grey text is exactly what a broken version of this looks like.
 *
 * ## innerHTML, and why it is still fenced off
 *
 * The tokenizer escapes: every token's text goes through `escape()` from `base/common/strings`,
 * and `tokenizeLineToHTML` maps `<`, `>` and `&` explicitly (textToHtmlTokenizer.js:66-74,134).
 * Verified against the version in `node_modules`, which is the only version this claim covers.
 *
 * It is an internal helper with no compatibility contract, so the output is **validated against a
 * shape** before it reaches `innerHTML` - see `isTokenizerOutput`. A version that stopped escaping
 * would fail that check and degrade to plain text rather than injecting an element. The cost of
 * the guard is one regex over a code block; the cost of not having it is arbitrary HTML from
 * whatever wrote the file.
 */

import { isWorkbenchStarted } from "../../workbench/host.js";

/**
 * The one shape `_tokenizeToString` produces, as an **exact** grammar:
 *
 * ```html
 * <div class="monaco-tokenized-source"><span class="mtk1">text</span><br/>…</div>
 * ```
 *
 * One wrapper, whose children are only `<br/>` and `<span class="…">…</span>`, whose text contains
 * no angle bracket at all - escaped source is `&lt;`/`&gt;`, so a raw `<` is markup the tokenizer
 * did not escape.
 *
 * Deliberately a whole-string match rather than "strip the tags I recognise and look for what is
 * left". That weaker form accepts `…</div><div class="x"></div>`, and it accepts *any* amount of
 * extra allowlisted markup - which is exactly the class of thing this guard exists to refuse if a
 * future version of the tokenizer ever stops escaping. Token class names are a space-separated
 * list (`mtk1 mtki mtkb`), which is why spaces are allowed inside the attribute and nowhere else.
 */
const TOKENIZED_SOURCE =
  /^<div class="monaco-tokenized-source">(?:<br\/>|<span class="[A-Za-z0-9 _-]*">[^<>]*<\/span>)*<\/div>$/;

/** Whether this string is safe to hand to `innerHTML`. See the header. */
export function isTokenizerOutput(html: string): boolean {
  return TOKENIZED_SOURCE.test(html);
}

/**
 * The language id a fence's info string names, or `null` for "no grammar".
 *
 * Two lookups, in this order:
 *
 * 1. `getLanguageIdByLanguageName`, which is keyed on a language's **aliases** - so `ts`, `sh` and
 *    `c++` all resolve, because that is what a fence is actually written with.
 * 2. `isRegisteredLanguageId`, for an info string that is already an id (`shellscript`) and does
 *    not happen to also be an alias.
 *
 * Anything else is `null`, which `tokenizeToString` renders as one unstyled - but still escaped -
 * token run. A resolved id proves only that the language is *registered*; whether its grammar
 * loads is the tokenizer's problem and the e2e colour assertion's.
 */
export function fenceLanguageId(languageService: LanguageServiceLike, info: string): string | null {
  const name = fenceLanguageName(info);
  return name ? registeredFenceLanguage(languageService, name) : null;
}

function fenceLanguageName(info: string): string {
  // ```ts title="x" - only the first word names a language.
  return info.trim().split(/\s+/, 1)[0] ?? "";
}

function registeredFenceLanguage(languageService: LanguageServiceLike, name: string): string | null {
  const languageId = languageService.getLanguageIdByLanguageName(name);
  if (languageId) return languageId;
  if (languageService.isRegisteredLanguageId(name)) return name;
  const compatibleId = SHELLSCRIPT_COMPAT_ALIASES[name.toLowerCase()];
  return compatibleId !== undefined && languageService.isRegisteredLanguageId(compatibleId) ? compatibleId : null;
}

/** As much of `ILanguageService` as this module asks for. */
export interface LanguageServiceLike {
  getLanguageIdByLanguageName(name: string): string | null;
  isRegisteredLanguageId(id: string): boolean;
  /** `ILanguageService.onDidChange` - fired every time a language is registered. */
  onDidChange(listener: () => void): { dispose(): void };
}

/** The shipped Monaco bundle includes the shellscript grammar, but not the PowerShell extension. */
const SHELLSCRIPT_COMPAT_ALIASES: Record<string, string> = {
  powershell: "shellscript",
  pwsh: "shellscript",
  ps1: "shellscript",
};

const LANGUAGE_WAIT_MS = 15_000;

interface LanguageLookup {
  answer: Promise<string | null>;
  finish(id: string | null): void;
}

interface LanguageRegistration {
  deadline: number;
  lookups?: Map<string, LanguageLookup>;
}

const languageRegistration = new WeakMap<LanguageServiceLike, LanguageRegistration>();

function waitForFenceLanguage(service: LanguageServiceLike, name: string): Promise<string | null> {
  let registration = languageRegistration.get(service);
  if (!registration) {
    registration = { deadline: Date.now() + LANGUAGE_WAIT_MS };
    languageRegistration.set(service, registration);
  }
  const remaining = registration.deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(null);

  if (!registration.lookups) {
    const active = registration;
    const lookups = new Map<string, LanguageLookup>();
    const close = () => {
      clearTimeout(timeout);
      subscription.dispose();
      active.lookups = undefined;
    };
    const subscription = service.onDidChange(() => {
      if (active.lookups !== lookups) return;
      for (const [requested, lookup] of lookups) {
        const id = registeredFenceLanguage(service, requested);
        if (!id) continue;
        lookups.delete(requested);
        lookup.finish(id);
      }
      if (!lookups.size) close();
    });
    const timeout = setTimeout(() => {
      close();
      for (const [requested, lookup] of lookups) {
        lookup.finish(registeredFenceLanguage(service, requested));
      }
    }, remaining);
    registration.lookups = lookups;
  }
  const { lookups } = registration;
  const existing = lookups.get(name);
  if (existing) return existing.answer;

  let resolveAnswer!: (id: string | null) => void;
  const answer = new Promise<string | null>((resolve) => { resolveAnswer = resolve; });
  lookups.set(name, { answer, finish: resolveAnswer });
  return answer;
}

/**
 * Services can become ready before the built-in grammar extensions add their languages.
 * An unrelated registration says nothing about the requested language, so keep watching
 * for that language until it appears or the bounded wait expires.
 */
export async function resolveFenceLanguage(service: LanguageServiceLike, info: string): Promise<string | null> {
  const name = fenceLanguageName(info);
  if (!name) return null;
  return registeredFenceLanguage(service, name) ?? waitForFenceLanguage(service, name);
}

interface Tokenizer {
  languageService: LanguageServiceLike;
  tokenizeToString(languageService: unknown, text: string, languageId: string | null): Promise<string>;
}

/**
 * Shared by fences once available. A later fence can retry a failed startup.
 *
 * Both imports are dynamic for the reason every VS Code import in this package is: those modules
 * reach CSS that only Vite's `?inline` plugin can load, so a static import would break every jsdom
 * test that transitively imports the markdown renderer. `isWorkbenchStarted()` is checked first
 * because `getService` *waits* for `initialize()` - with no workbench it never settles, and a
 * pending promise per fence is a leak, not a degradation.
 */
let tokenizer: Promise<Tokenizer | null> | undefined;

async function loadTokenizer(): Promise<Tokenizer | null> {
  if (!isWorkbenchStarted()) return null;
  try {
    const [{ getService, ILanguageService }, { tokenizeToString }, { applyWorkbenchTheme }] = await Promise.all([
      import("@codingame/monaco-vscode-api"),
      import("@codingame/monaco-vscode-api/vscode/vs/editor/common/languages/textToHtmlTokenizer"),
      import("../../workbench/theme.js"),
    ]);
    // The first tokens depend on the active theme's scopes. VS Code's default theme can
    // produce only mtk1 spans while the workbench is still applying CADRE's token colors.
    const mode = document.documentElement.dataset.mode === "dark" ? "dark" : "light";
    if (!(await applyWorkbenchTheme(mode))) return null;
    const languageService = (await getService(ILanguageService)) as unknown as LanguageServiceLike;
    return { languageService, tokenizeToString };
  } catch (err) {
    // Highlighting is decoration. Losing it must cost a console line, not a blank code block.
    console.warn("[cadre] fenced-code highlighting is unavailable", err);
    return null;
  }
}

const MAX_TOKEN_CACHE = 256;
const MAX_CACHED_CODE_CHARS = 32_768;
/**
 * Bounded LRU cache of validated tokenized HTML keyed by `${languageId}\0${code}`.
 * Token spans only carry `.mtk*` class names (theme colors are CSS rules), so output depends solely
 * on `(languageId, code)` and stays valid across theme switches and transcript re-mounts.
 */
const tokenCache = new Map<string, string>();

/**
 * Tokenized HTML for one fence, or `null` when the block must stay plain text.
 *
 * `null` is a first-class answer, not a failure: jsdom, a page with no workbench, an unloadable
 * grammar and output that fails the shape check all land here, and the caller renders the source
 * exactly as it did before this file existed.
 */
export async function tokenizeFence(code: string, info: string): Promise<string | null> {
  if (!info.trim()) return null;
  const pending = tokenizer ??= loadTokenizer();
  const loaded = await pending;
  if (!loaded) {
    if (tokenizer === pending) tokenizer = undefined;
    return null;
  }
  const languageId = await resolveFenceLanguage(loaded.languageService, info);
  // An unknown language is *not* worth tokenizing: `tokenizeToString(…, null)` returns the source
  // in one `mtk1` span, which is what the plain `<code>` already renders, minus a DOM round trip.
  if (!languageId) return null;
  const cacheable = code.length <= MAX_CACHED_CODE_CHARS;
  const cacheKey = cacheable ? `${languageId}\u0000${code}` : "";
  if (cacheable) {
    const cached = tokenCache.get(cacheKey);
    if (cached !== undefined) {
      // Refresh LRU recency.
      tokenCache.delete(cacheKey);
      tokenCache.set(cacheKey, cached);
      return cached;
    }
  }
  let html: string;
  try {
    html = await loaded.tokenizeToString(loaded.languageService, code, languageId);
  } catch (err) {
    console.warn(`[cadre] could not tokenize a ${languageId} fence`, err);
    return null;
  }
  if (!isTokenizerOutput(html)) return null;
  if (cacheable) {
    if (tokenCache.size >= MAX_TOKEN_CACHE) {
      const oldest = tokenCache.keys().next().value;
      if (oldest !== undefined) tokenCache.delete(oldest);
    }
    tokenCache.set(cacheKey, html);
  }
  return html;
}
