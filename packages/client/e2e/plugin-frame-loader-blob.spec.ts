/**
 * The one assumption plan 1 of the plugin-packages design cannot reason its way to: a
 * `sandbox="allow-scripts"` frame (opaque origin, no `allow-same-origin`) executing a module it
 * minted itself as a `blob:` URL, under a parent CSP whose `script-src` carries hashes plus `blob:`.
 * Chromium is WebView2; WebKit is WKWebView and WebKitGTK. Both must pass or the loader design
 * changes — see `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` §3.3.
 *
 * Runs under two engines via `playwright.loader.config.ts`
 * (`pnpm --filter @cadre/client test:loader-proof`). The default chromium suite sweeps it up too,
 * because nothing in the main config's `testIgnore` excludes it — and that is safe because the
 * spec needs neither the dev server nor the daemon: the host page is served by `page.route` from
 * a made-up origin.
 *
 * Two variants, one policy shape each:
 *
 * - `'unsafe-inline'`: the plainest policy that lets the fixture's own inline scripts run, so a
 *   failure here is about `blob:` in the sandboxed frame and nothing else.
 * - hashes: the shape the shipped app uses. The host bootstrap and the loader module each get a
 *   `'sha256-…'` computed over their exact text, and `'unsafe-inline'` is gone. A `srcdoc` frame
 *   inherits its creator's policy, so the loader's hash has to be in the *host's* header — which is
 *   the thing worth proving, since the loader is the one inline script the shipped policy must
 *   name.
 */
import { createHash } from "node:crypto";

import { test, expect, type Page } from "@playwright/test";

/**
 * The loader: the inline module the sandboxed frame boots with. It waits for the parent to post a
 * plugin document, swaps that in as the frame's own markup (inline scripts inserted through
 * `innerHTML` never execute, which is the point), then runs each `<script type="module">` in
 * document order by minting a `blob:` URL for its text and `import()`ing it.
 *
 * It reports one of two outcomes, so the negative case below is a message rather than a
 * wall-clock race: `loaded` once every module ran, or `refused` with the rejection's name and
 * message when an `import()` was blocked. A race on a timeout could not tell "the loader ran and
 * the import was refused" from "the loader never ran at all".
 */
const LOADER_MODULE = `
window.addEventListener("message", async (event) => {
  if (event.source !== window.parent) return;
  const html = event.data && event.data.html;
  if (typeof html !== "string") return;
  document.documentElement.innerHTML = html;
  for (const script of Array.from(document.querySelectorAll('script[type="module"]'))) {
    const url = URL.createObjectURL(new Blob([script.textContent], { type: "text/javascript" }));
    try {
      await import(url);
    } catch (error) {
      window.parent.postMessage({ type: "refused", name: error && error.name, message: error && error.message }, "*");
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  window.parent.postMessage({ type: "loaded", text: document.body.innerText, order: globalThis.__order }, "*");
});
`;

const LOADER = `<!DOCTYPE html><html><body><script type="module">${LOADER_MODULE}</script></body></html>`;

/**
 * The plugin document. Two modules that share `globalThis.__order` and append to one element,
 * so the assertion is on *order*, not merely on "something ran" — `import()` is awaited in
 * sequence and a loader that fired them concurrently could still print "first second" by luck
 * only if the second module did not depend on the first, which here it does.
 */
const PLUGIN_DOCUMENT = `<html><head><style>body{color:rgb(1,2,3)}</style></head><body><div id="root"></div>
<script type="module">globalThis.__order = ["a"]; document.getElementById("root").textContent = "first";</script>
<script type="module">globalThis.__order.push("b"); document.getElementById("root").textContent += " second";</script>
</body></html>`;

/**
 * A JS string literal safe to embed inside an HTML `<script>`. `JSON.stringify` alone is not: the
 * HTML tokenizer reads a script element's body without regard to JS string context, and two byte
 * sequences change its state there. `</` (as in the `</script>` both documents below contain)
 * ends the element at the first one it sees, leaving the bootstrap a syntax error and the rest of
 * the string as page text. `<!--` opens the "script data escaped" state, in which a later
 * `<script` / `</script` pair is swallowed rather than ending the element. Both are escaped with a
 * backslash after the `<`, which is the same characters to JS and a different byte to the tokenizer.
 */
function scriptSafeString(text: string): string {
  return JSON.stringify(text).replace(/<\//g, "<\\/").replace(/<!--/g, "<\\!--");
}

/** The host page's own inline bootstrap: build the sandboxed frame and post the document in. */
const BOOTSTRAP = `
window.__result = new Promise((resolve) => window.addEventListener("message", (e) => {
  if (!e.data) return;
  if (e.data.type === "loaded") resolve({ type: "loaded", text: e.data.text, order: e.data.order });
  if (e.data.type === "refused") resolve({ type: "refused", name: e.data.name, message: e.data.message });
}));
const iframe = document.createElement("iframe");
iframe.setAttribute("sandbox", "allow-scripts");
iframe.addEventListener("load", () => iframe.contentWindow.postMessage({ html: ${scriptSafeString(PLUGIN_DOCUMENT)} }, "*"));
iframe.srcdoc = ${scriptSafeString(LOADER)};
document.body.appendChild(iframe);
`;

const HOST_BODY = `<!DOCTYPE html><html><body><script>${BOOTSTRAP}</script></body></html>`;

/** A CSP `'sha256-…'` source over the exact text of an inline script. */
function sha256Source(scriptText: string): string {
  return `'sha256-${createHash("sha256").update(scriptText, "utf8").digest("base64")}'`;
}

const HOST_URL = "http://cadre-loader.test/host.html";

/**
 * What the loader reports back: the rendered text and the order once every module has run, or the
 * rejection an `import()` was refused with.
 */
type LoaderResult =
  | { type: "loaded"; text: string; order: string[] }
  | { type: "refused"; name: string; message: string };

async function runLoaderProof(page: Page, scriptSrc: string): Promise<LoaderResult> {
  await page.route("**/host.html", (route) =>
    route.fulfill({
      status: 200,
      headers: {
        "content-type": "text/html",
        "content-security-policy": `default-src 'self'; script-src ${scriptSrc}; style-src 'self' 'unsafe-inline'`,
      },
      body: HOST_BODY,
    }),
  );
  await page.goto(HOST_URL);
  return page.evaluate(() => (window as unknown as { __result: Promise<LoaderResult> }).__result);
}

/** Both modules ran, in order, and the second saw the first's work. */
function expectLoaded(result: LoaderResult): void {
  expect(result.type).toBe("loaded");
  if (result.type !== "loaded") return;
  expect(result.text.trim()).toBe("first second");
  expect(result.order).toEqual(["a", "b"]);
}

test("a sandboxed frame executes a posted document's modules in order via blob imports", async ({ page }) => {
  const result = await runLoaderProof(page, "'self' 'unsafe-inline' blob:");
  expectLoaded(result);
});

test("the same, under the shipped policy shape: hashes for the inline scripts, no 'unsafe-inline'", async ({
  page,
}) => {
  const result = await runLoaderProof(page, `'self' ${sha256Source(BOOTSTRAP)} ${sha256Source(LOADER_MODULE)} blob:`);
  expectLoaded(result);
});

test("control: without blob: in script-src the sandboxed frame cannot import its own module", async ({ page }) => {
  // The proof above is only worth something if the policy is actually enforced inside the frame.
  // Drop `blob:` and the loader still runs (its hash is present) but its `import()` rejects — and
  // it says so, which is what separates "policy enforced" from "loader never started".
  const result = await runLoaderProof(page, `'self' ${sha256Source(BOOTSTRAP)} ${sha256Source(LOADER_MODULE)}`);
  expect(result.type).toBe("refused");
  if (result.type !== "refused") return;
  expect(result.name).toBe("TypeError");
});
