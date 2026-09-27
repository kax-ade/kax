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
/** Host → loader: `{ type, html }`, the package's self-contained frame document. */
export const PLUGIN_FRAME_DOCUMENT_MESSAGE = "cadre-plugin-bridge.document";
/** Loader → host: `{ type }` once every module ran, or `{ type, error }` when one could not. */
export const PLUGIN_FRAME_LOADED_MESSAGE = "cadre-plugin-bridge.loaded";

export type DocumentPlan = { kind: "run"; html: string } | { kind: "refuse"; reason: string };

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
  const data = raw as { type?: unknown; html?: unknown };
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
  return { kind: "run", html: data.html };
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
    } catch (error) {
      win.parent.postMessage({ type: PLUGIN_FRAME_LOADED_MESSAGE, error: String(error instanceof Error ? error.message : error) }, "*");
    }
  });
}
