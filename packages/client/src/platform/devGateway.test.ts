// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

/**
 * The dev server's path split against the Caddyfile's, which is the source of truth.
 *
 * The split exists twice -- once in deploy/caddy/Caddyfile for every real deployment, once in
 * vite.config.ts so that `pnpm dev` has a single origin answering the whole sign-in flow. Two
 * copies of a routing table drift, and this drift is close to undetectable by hand: a route that
 * lands on the wrong service answers 404, which `probeRelay` reports as "that isn't a CADRE relay"
 * and every other caller reports as a generic failure. So the expectations here are *parsed out of
 * the Caddyfile* rather than restated.
 *
 * Compared **in both directions**. Asserting only that caddy's routes are present would pass on a
 * vite table that had gone stale (a route caddy dropped) or over-broad (an exact route loosened to
 * a prefix) -- neither of which any sampled path would reveal.
 *
 * Node rather than jsdom: reads files, and resolves a vite config.
 */
const CLIENT_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const CADDYFILE = resolve(CLIENT_ROOT, "..", "..", "deploy", "caddy", "Caddyfile");

const API = "http://127.0.0.1:8788";
const RELAY = "http://127.0.0.1:8790";

/** Exact entries and `/*` entries of one caddy matcher, kept apart because they mean different things. */
interface Routes { exact: string[]; prefix: string[] }

function caddyRoutes(matcher: "api" | "relay"): Routes {
  const source = readFileSync(CADDYFILE, "utf8");
  // Only the directive line, not the prose above it -- the comments in that file quote the table
  // as documentation, and matching those would make this test pass on a stale comment.
  const line = source.split(/\r?\n/).find((text) => text.trim().startsWith(`@${matcher} path `));
  if (!line) throw new Error(`Caddyfile has no \`@${matcher} path\` directive`);
  const entries = line.trim().slice(`@${matcher} path `.length).split(/\s+/).filter(Boolean);
  return {
    exact: entries.filter((path) => !path.endsWith("/*")).sort(),
    prefix: entries.filter((path) => path.endsWith("/*")).map((path) => path.slice(0, -2)).sort(),
  };
}

/**
 * The vite proxy's keys, decoded back into the path sets they were built from.
 *
 * Reads the shapes vite.config.ts emits: `^<path>(?:\?|$)` for an exact route and `^<path>/` for a
 * `/*` one. A key in neither shape is returned as `unknown` so that a hand-written entry cannot
 * slip past this comparison by being unparseable.
 */
function viteRoutes(proxy: Record<string, unknown>, target: string): Routes & { unknown: string[] } {
  const unescape = (pattern: string): string => pattern.replace(/\\(.)/g, "$1");
  const keys = Object.entries(proxy)
    .filter(([, options]) => (options as { target?: string }).target === target)
    .map(([key]) => key);
  const exact: string[] = [];
  const prefix: string[] = [];
  const unknown: string[] = [];
  for (const key of keys) {
    const exactMatch = /^\^(.*)\(\?:\\\?\|\$\)$/.exec(key);
    const prefixMatch = /^\^(.*)\/$/.exec(key);
    if (exactMatch) exact.push(unescape(exactMatch[1]));
    else if (prefixMatch) prefix.push(unescape(prefixMatch[1]));
    else unknown.push(key);
  }
  return { exact: exact.sort(), prefix: prefix.sort(), unknown };
}

/**
 * Where vite's proxy would send a request, by vite's own rule.
 *
 * A key starting with `^` is a RegExp tested against `req.url`; anything else is a prefix of it.
 * `req.url` **includes the query string**, which is the whole reason the exact patterns carry a
 * `(?:\?|$)` terminator -- see `exactRoute` in vite.config.ts.
 */
function routeOf(proxy: Record<string, unknown>, url: string): string | undefined {
  for (const [key, options] of Object.entries(proxy)) {
    const hit = key.startsWith("^") ? new RegExp(key).test(url) : url.startsWith(key);
    if (hit) return (options as { target: string }).target;
  }
  return undefined;
}

/**
 * Resolve the dev config with the deployment overrides cleared.
 *
 * `CADRE_DEV_API_ORIGIN`, `CADRE_DEV_RELAY_ORIGIN` and `CADRE_OFFICIAL_RELAY_URL` are all
 * supported knobs, so a developer or CI job that sets one would otherwise fail this suite for
 * configuring the thing it is allowed to configure. The assertions below are about the defaults.
 */
async function devProxy(): Promise<Record<string, unknown>> {
  return withCleanEnv(async () => {
    const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "serve", "development");
    return (config.server?.proxy ?? {}) as Record<string, unknown>;
  });
}

async function withCleanEnv<T>(run: () => Promise<T>): Promise<T> {
  const names = ["CADRE_DEV_API_ORIGIN", "CADRE_DEV_RELAY_ORIGIN", "CADRE_OFFICIAL_RELAY_URL"];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("the dev gateway", () => {
  it("claims exactly the routes caddy gives cadre-api, no more and no fewer", async () => {
    const proxy = await devProxy();
    const mine = viteRoutes(proxy, API);
    expect(mine.unknown).toEqual([]);
    const caddy = caddyRoutes("api");
    // Guards on the parse: an empty side would make the comparison vacuously true, and an empty
    // list is exactly what a regex that stopped matching the directive would produce.
    expect(caddy.exact.length + caddy.prefix.length).toBeGreaterThan(8);
    expect(mine.exact).toEqual(caddy.exact);
    expect(mine.prefix).toEqual(caddy.prefix);
  });

  it("claims exactly the routes caddy gives cadre-relay, minus the socket", async () => {
    const proxy = await devProxy();
    const mine = viteRoutes(proxy, RELAY);
    expect(mine.unknown).toEqual([]);
    const caddy = caddyRoutes("relay");
    expect(caddy.exact.length + caddy.prefix.length).toBeGreaterThan(4);
    // `/relay/v1` is in caddy's exact list and in vite's too -- it is simply carried by the `ws`
    // entry, which this decoder sees like any other exact route.
    expect(mine.exact).toEqual(caddy.exact);
    expect(mine.prefix).toEqual(caddy.prefix);
  });

  it("routes every caddy path to the right service, with and without a query string", async () => {
    const proxy = await devProxy();
    for (const [matcher, target] of [["api", API], ["relay", RELAY]] as const) {
      const { exact, prefix } = caddyRoutes(matcher);
      const paths = [...exact, ...prefix.map((path) => `${path}/probe`)];
      for (const path of paths) {
        expect(routeOf(proxy, path), path).toBe(target);
        // Measured, not hypothetical: with a bare `$` terminator, `/machines` answered 401 from
        // the relay and `/machines?x=1` answered `200 text/html` from the SPA.
        expect(routeOf(proxy, `${path}?cursor=1`), `${path}?cursor=1`).toBe(target);
      }
    }
  });

  it("upgrades /relay/v1, which is the only route that is a socket", async () => {
    const proxy = await devProxy();
    const entry = Object.entries(proxy).find(([key]) => new RegExp(key).test("/relay/v1"));
    expect(entry?.[1]).toMatchObject({ target: RELAY, ws: true });
  });

  it("claims neither the app's own routes nor the near misses around its routes", async () => {
    // The proxy sits in front of the page itself, so an over-broad entry does not 404 -- it
    // serves a *service's* answer where the bundle should be, and the app comes up blank. The
    // second group is what an exact route loosened into a prefix would start swallowing.
    const proxy = await devProxy();
    const untouched = [
      "/", "/index.html", "/scenarios.html", "/src/main.tsx", "/@vite/client", "/assets/x.js",
      "/users-elsewhere", "/organisation", "/versions", "/machinesetc", "/archived", "/relay/v2",
    ];
    for (const url of untouched) expect(routeOf(proxy, url), url).toBeUndefined();
  });

  it("is absent from a build, which has no server to proxy through", async () => {
    const built = await withCleanEnv(() =>
      resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "build", "production"),
    );
    // Vite carries `server` config into a build resolution, so this asserts what the *artifact*
    // depends on: nothing here should make a shipped app expect a gateway on its own origin.
    expect(built.define?.CADRE_OFFICIAL_RELAY_URL).toBe(JSON.stringify(""));
  });
});
