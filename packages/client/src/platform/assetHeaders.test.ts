// @vitest-environment node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

/**
 * The CORS header that lets an **opaque-origin** frame load this build's own ES modules.
 *
 * `src/workbench/pluginBundles.ts` points the Asset Studio frame at `/asset-studio.html` and
 * sandboxes it to `allow-scripts` with no `allow-same-origin`, on purpose. That makes the frame's
 * origin `null`, and an ES module fetch is always CORS-mode -- so the entry point is refused unless
 * the response says `Access-Control-Allow-Origin: *`, which is the only value `null` matches. The
 * failure is silent in the only way that matters: the frame loads its document, the script never
 * runs, and the pane is simply empty.
 *
 * `e2e/plugin-editor.spec.ts` is the real-browser proof. This is the cheap guard beside it, because
 * the header is one line in a config nobody reads and its absence looks like a broken component.
 *
 * Node rather than jsdom: resolves a vite config.
 */
const CLIENT_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

const header = (headers: Record<string, string> | undefined, name: string): string | undefined =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

describe("public bundled assets", () => {
  it.each([
    ["the dev server", "server"],
    ["the preview server", "preview"],
  ] as const)("are readable from an opaque origin on %s", async (_name, which) => {
    const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "serve", "development");
    const headers = config[which]?.headers as Record<string, string> | undefined;
    expect(header(headers, "access-control-allow-origin")).toBe("*");
    // `*` and credentials are mutually exclusive by spec, and these are public build outputs: the
    // frame's only channel to the host is the transferred MessagePort, never a cookie.
    expect(header(headers, "access-control-allow-credentials")).toBeUndefined();
  });

  it.each([
    ["the dev server", "server"],
    ["the preview server", "preview"],
  ] as const)("disables vite's own cors middleware on %s", async (_name, which) => {
    const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "serve", "development");
    // Vite's cors middleware runs *before* `server.proxy`, so leaving it enabled would stamp the
    // header on cadre-api's and cadre-relay's answers too -- and it is also the wrong tool for the
    // opaque origin the sandboxed plugin frame carries: its default allowlist is a `localhost`
    // pattern that a `null` origin never matches, so the middleware sets nothing for that request
    // but can still poison a *different*, same-origin request's cached transform result with a
    // concrete `Access-Control-Allow-Origin` value the plugin frame then trips over. `false` (not
    // merely omitted -- omitting it leaves vite's `cors !== false` default active) turns it off
    // outright; `server.headers`/`preview.headers` above is the only origin grant left.
    expect(config[which]?.cors).toBe(false);
  });
});
