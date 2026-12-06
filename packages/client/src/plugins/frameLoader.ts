/**
 * The one frame document the app ships and hashes: it receives a package's frame HTML from the
 * host and runs it. Spec 2026-09-08 §3.3.
 *
 * A plugin frame is `sandbox="allow-scripts"` `srcdoc`, so it inherits the app's CSP, whose
 * `script-src` names the hash of every inline script the build knew about. A package installed at
 * runtime was not known about, so its inline module could not run -- which is why the app ships
 * exactly one frame document, this one (`plugin-frame-loader.html` → `frameLoader.entry.ts`), and
 * hashes only that. The loader waits for the host to post a package's document, swaps it in as its
 * own markup (scripts inserted through `innerHTML` never execute, which is the point), then runs
 * each `<script type="module">` in document order by minting a `blob:` URL for its text and
 * `import()`ing it. That needs `blob:` in `script-src` and nothing else, and a `blob:` script URL
 * can only be minted by script already running in the page.
 *
 * Everything that decides is in `planDocument`, which touches no DOM; `executeModules` is the
 * blob-import loop over a parsed document; `runLoader` is the thin DOM shell around both. This
 * module has no imports, because it is bundled into the frame on its own.
 */

/** A document above this many UTF-8 bytes is refused before it is parsed. */
export const PLUGIN_FRAME_MAX_BYTES = 32 * 1024 * 1024;
/** Host → loader: `{ type, html, autoHeight? }`, the package's self-contained frame document. */
export const PLUGIN_FRAME_DOCUMENT_MESSAGE = "cadre-plugin-bridge.document";
/** Loader → host: `{ type }` once every module ran, or `{ type, error }` when one could not. */
export const PLUGIN_FRAME_LOADED_MESSAGE = "cadre-plugin-bridge.loaded";
/** Loader → host: `{ type, height }`, intrinsic content height in CSS pixels for auto-sized sections (#1103). */
export const PLUGIN_FRAME_HEIGHT_MESSAGE = "cadre-plugin-bridge.frame.height";

export type DocumentPlan = { kind: "run"; html: string; autoHeight?: boolean } | { kind: "refuse"; reason: string };

const FETCHES_A_SCRIPT = /<script\b[^>]*\bsrc\s*=/i;
const HAS_INLINE_MODULE = /<script\b[^>]*type="module"[^>]*>[^<]/;

/**
 * A frame document is self-contained by construction (`vite.plugin.config.ts` inlines everything);
 * one that still fetches a script is refused, and so is one with nothing to run. The same rule the
 * boot fetch applies to the loader itself (`workbench/pluginFrameLoader.ts`).
 */
export function isSelfContainedPluginDocument(html: string): boolean {
  return HAS_INLINE_MODULE.test(html) && !FETCHES_A_SCRIPT.test(html);
}

/** Refuse anything that is not a self-contained document: no `<script src>`, at least one module. */
export function planDocument(raw: unknown): DocumentPlan {
  if (typeof raw !== "object" || raw === null) return { kind: "refuse", reason: "not a message" };
  const data = raw as { type?: unknown; html?: unknown; autoHeight?: unknown };
  if (data.type !== PLUGIN_FRAME_DOCUMENT_MESSAGE) return { kind: "refuse", reason: "not a document message" };
  if (typeof data.html !== "string") return { kind: "refuse", reason: "no html" };
  // Bytes, as the daemon's own cap on the file is, not UTF-16 units: a string's `length` undercounts
  // anything outside ASCII by up to three to one. The cheap check first, since a string of more units
  // than the cap cannot encode to fewer bytes.
  if (data.html.length > PLUGIN_FRAME_MAX_BYTES || new TextEncoder().encode(data.html).byteLength > PLUGIN_FRAME_MAX_BYTES) {
    return { kind: "refuse", reason: "document too large" };
  }
  if (FETCHES_A_SCRIPT.test(data.html)) return { kind: "refuse", reason: "document fetches a script" };
  if (!HAS_INLINE_MODULE.test(data.html)) return { kind: "refuse", reason: "document has no module script" };
  return data.autoHeight === true ? { kind: "run", html: data.html, autoHeight: true } : { kind: "run", html: data.html };
}

/** `import()` of a URL the loader minted; injectable so the loop can be tested without a module loader. */
export type ImportModule = (url: string) => Promise<unknown>;

const importBlob: ImportModule = (url) => import(/* @vite-ignore */ url);

/**
 * Execute one parsed document's module scripts in order through blob imports, removing each script
 * element once it ran, and answer how many ran. Sequential and awaited: the built-ins with upstream
 * side-effect scripts depend on the order (`vite.plugin.config.ts`). A rejected import stops the
 * loop and propagates; its blob is revoked either way.
 */
export async function executeModules(doc: Document, importModule: ImportModule = importBlob): Promise<number> {
  const scripts = Array.from(doc.querySelectorAll('script[type="module"]'));
  for (const script of scripts) {
    const url = URL.createObjectURL(new Blob([script.textContent ?? ""], { type: "text/javascript" }));
    try {
      await importModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    script.remove();
  }
  return scripts.length;
}

/**
 * Measure a loaded document's intrinsic content height in CSS pixels without tying it to the
 * iframe viewport's own height (`body.scrollHeight` expands to fill `height: 100%` and cannot
 * shrink back down). Uses direct body children's bounding boxes when laid out, falling back to
 * `scrollHeight` when children carry no layout boxes (e.g. text-only body or headless DOMs).
 */
export function measureDocumentHeight(win: Window): number {
  const body = win.document.body;
  if (!body) return 0;
  const styleOf = (el: Element): CSSStyleDeclaration | null =>
    typeof win.getComputedStyle === "function" ? win.getComputedStyle(el) : null;
  const px = (value: string | undefined): number => {
    const n = Number.parseFloat(value ?? "");
    return Number.isFinite(n) ? n : 0;
  };
  const bodyStyle = styleOf(body);
  const bodyRect = body.getBoundingClientRect();
  const scrollY = typeof win.scrollY === "number" && Number.isFinite(win.scrollY) ? win.scrollY : 0;
  const marginTop = px(bodyStyle?.marginTop);
  const marginBottom = px(bodyStyle?.marginBottom);
  const padBottom = px(bodyStyle?.paddingBottom);
  const borderBottom = px(bodyStyle?.borderBottomWidth);
  let maxBottom = 0;
  for (const child of Array.from(body.children)) {
    const rect = child.getBoundingClientRect();
    const childStyle = styleOf(child);
    const overflowVisible = !childStyle || (childStyle.overflowY !== "hidden" && childStyle.overflowY !== "clip" && childStyle.overflowY !== "auto" && childStyle.overflowY !== "scroll");
    const effectiveBottom = overflowVisible ? Math.max(rect.bottom, rect.top + child.scrollHeight) : rect.bottom;
    const childBottom = effectiveBottom + scrollY + px(childStyle?.marginBottom);
    if ((rect.height > 0 || (overflowVisible && child.scrollHeight > 0)) && childBottom > maxBottom) {
      maxBottom = childBottom;
    }
  }
  const baseHeight = maxBottom > 0
    ? Math.ceil(maxBottom + padBottom + borderBottom + marginBottom)
    : Math.ceil(Math.max(body.scrollHeight, bodyRect.height) + marginTop + marginBottom);
  // If descendants overflow past a shorter direct child, scrollHeight exceeds the current iframe
  // viewport even when direct children report a smaller box. Only include scrollHeight when it
  // exceeds the viewport so shrinking content can still reduce the frame's height.
  const viewportHeight = typeof win.innerHeight === "number" && Number.isFinite(win.innerHeight) ? win.innerHeight : 0;
  const docScrollHeight = Math.max(win.document.documentElement?.scrollHeight ?? 0, body.scrollHeight);
  if (docScrollHeight > viewportHeight && docScrollHeight > baseHeight) {
    return Math.ceil(docScrollHeight);
  }
  return baseHeight;
}

function observeFrameHeight(win: Window): void {
  const body = win.document.body;
  if (!body) return;
  let lastHeight: number | undefined;
  let lastViewportHeight: number | undefined;
  let mutatedSinceReport = false;
  let scheduled = false;
  let disposed = false;

  const viewportHeightOf = (): number =>
    typeof win.innerHeight === "number" && Number.isFinite(win.innerHeight) ? win.innerHeight : 0;

  const report = (): void => {
    scheduled = false;
    if (disposed) return;
    const height = measureDocumentHeight(win);
    const viewportHeight = viewportHeightOf();
    const hadMutation = mutatedSinceReport;
    mutatedSinceReport = false;
    if (!Number.isFinite(height) || height <= 0 || height === lastHeight) {
      lastViewportHeight = viewportHeight;
      return;
    }
    // Break viewport-proportional feedback loops (e.g. `min-height: 100vh` inside a body with
    // margins): if no DOM mutation occurred and the measured height grew by the same amount the
    // iframe viewport just grew, stop walking up to the host's cap.
    if (
      !hadMutation
      && lastHeight !== undefined
      && lastViewportHeight !== undefined
      && viewportHeight > lastViewportHeight
      && height > lastHeight
      && Math.abs((height - lastHeight) - (viewportHeight - lastViewportHeight)) <= 2
    ) {
      lastViewportHeight = viewportHeight;
      return;
    }
    lastHeight = height;
    lastViewportHeight = viewportHeight;
    win.parent.postMessage({ type: PLUGIN_FRAME_HEIGHT_MESSAGE, height }, "*");
  };

  const schedule = (): void => {
    if (disposed || scheduled) return;
    scheduled = true;
    if (typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(report);
    else queueMicrotask(report);
  };

  const observers: Array<{ disconnect(): void }> = [];
  const winGlobals = win as Window & typeof globalThis;
  const observedChildren = new Set<Element>();
  let resizeObserver: ResizeObserver | undefined;
  const syncChildResizeObservers = (): void => {
    if (!resizeObserver) return;
    const current = new Set(Array.from(body.children));
    for (const el of observedChildren) {
      if (!current.has(el)) {
        resizeObserver.unobserve(el);
        observedChildren.delete(el);
      }
    }
    for (const el of current) {
      if (!observedChildren.has(el)) {
        resizeObserver.observe(el);
        observedChildren.add(el);
      }
    }
  };
  if (typeof winGlobals.ResizeObserver === "function") {
    resizeObserver = new winGlobals.ResizeObserver(schedule);
    resizeObserver.observe(body);
    syncChildResizeObservers();
    observers.push(resizeObserver);
  }
  if (typeof winGlobals.MutationObserver === "function") {
    const mutation = new winGlobals.MutationObserver(() => {
      mutatedSinceReport = true;
      syncChildResizeObservers();
      schedule();
    });
    mutation.observe(body, { childList: true, subtree: true, attributes: true, characterData: true });
    observers.push(mutation);
  }
  if (typeof win.addEventListener === "function") {
    win.addEventListener("pagehide", () => {
      disposed = true;
      for (const observer of observers) observer.disconnect();
    }, { once: true });
  }
  report();
}

/**
 * Wire the loader to `win`. One document per frame: the first accepted `document` message from
 * `win.parent` wins and every later one is ignored, as is any message from another source. The
 * outcome goes back to the parent as a `loaded` message; on failure it carries the error's text,
 * which is for the console -- the host never shows it (`pluginBridge.ts`'s generic-failure rule).
 */
export function runLoader(win: Window = window, importModule: ImportModule = importBlob): void {
  let taken = false;
  win.addEventListener("message", async (event: MessageEvent) => {
    if (event.source !== win.parent || taken) return;
    const plan = planDocument(event.data);
    if (plan.kind === "refuse") return;
    taken = true;
    try {
      // Inside the `try`: a setter that throws (a document the parser refuses) is a failed load the
      // host must hear about, not a frame that stays silent until the host's deadline.
      win.document.documentElement.innerHTML = plan.html;
      await executeModules(win.document, importModule);
      win.parent.postMessage({ type: PLUGIN_FRAME_LOADED_MESSAGE }, "*");
      if (plan.autoHeight) observeFrameHeight(win);
    } catch (error) {
      win.parent.postMessage({ type: PLUGIN_FRAME_LOADED_MESSAGE, error: String(error instanceof Error ? error.message : error) }, "*");
    }
  });
}
