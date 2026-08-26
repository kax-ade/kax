// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { APP_BUILD, BUILD_VERSION } from "./buildVersion.js";
import { webPlatform } from "./platform.web.js";

/**
 * Node rather than jsdom: the point of these assertions is to compare the number compiled into the
 * bundle against the file it is supposed to come from, and under jsdom `import.meta.url` is an
 * `http:` URL that `readFileSync` refuses.
 */
const here = fileURLToPath(new URL(".", import.meta.url));
const TAURI_CONF = resolve(here, "..", "..", "src-tauri", "tauri.conf.json");

/** The single place the product version is declared for everything the bundler touches. */
const CONF_VERSION: string = JSON.parse(readFileSync(TAURI_CONF, "utf8")).version;

describe("the version this bundle was built from", () => {
  it("is the one tauri.conf.json declares", () => {
    // `vite.config.ts`'s `define` is the only thing carrying it across. A define that stopped being
    // applied leaves `BUILD_VERSION` at its "dev" fallback with nothing else failing, so About
    // would quietly stop naming a build - which is the entire failure this surface exists to end.
    expect(BUILD_VERSION).toBe(CONF_VERSION);
    expect(BUILD_VERSION).not.toBe("dev");
  });

  it("is what the web build reports as its app version", () => {
    // The relay-served build has no Tauri runtime to ask. It used to answer the literal string
    // "web" in the slot labelled Version, which no bug report can quote.
    return expect(webPlatform.getAppVersion()).resolves.toBe(CONF_VERSION);
  });
});

/**
 * #451's app half. `BUILD_VERSION` above is `0.1.0` in every build ever made, which is precisely why
 * it cannot answer "is the engine I am talking to older than me".
 */
describe("the source revision this bundle was built from", () => {
  it("is the checkout's own HEAD, carried across by the define", () => {
    // The whole mechanism is one `define`, and a define that stops being applied fails **silently**:
    // `APP_BUILD` drops to null, `engineBuildSkew` then returns undefined for every input, and the
    // diagnostic is gone with nothing red. This is the test that notices.
    const head = execFileSync("git", ["log", "-1", "--format=%h%n%cI"], { cwd: here, encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => line.trim());
    expect(APP_BUILD).toEqual({ commit: head[0], committedAt: head[1] });
  });

  it("is orderable, which is the only thing the comparison needs of it", () => {
    // `engineBuildSkew` calls `Date.parse` on this. A stamp it cannot parse makes the diagnostic
    // silently unreachable rather than wrong, so the shape is pinned here rather than inferred.
    expect(Number.isNaN(Date.parse(APP_BUILD?.committedAt ?? ""))).toBe(false);
  });
});
