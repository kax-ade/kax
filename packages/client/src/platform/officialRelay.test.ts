// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

/**
 * What each kind of build bakes into `CADRE_OFFICIAL_RELAY_URL`.
 *
 * Node rather than jsdom for buildVersion.test.ts's reason: this reads the config off disk.
 *
 * Asserted against the resolved config rather than against `OFFICIAL_RELAY_URL`, because the
 * value visible under vitest is only ever the one vitest's own mode produces -- a single module
 * constant cannot show that `vite dev` and `vite build` disagree, and the disagreement is the
 * behaviour. `resolveConfig` rather than importing vite.config.ts directly, because a static
 * import would drag that file into `tsc --noEmit`'s program (tsconfig includes only src and e2e),
 * where a pre-existing esbuild-version conflict in its `optimizeDeps` fails the typecheck gate.
 *
 * The failure this guards against is silent in both directions: a dev server that stops offering
 * the local relay looks like an empty dialog, and a *release* that starts offering `localhost`
 * ships a first-run button pointing at a port on the user's own machine.
 */
const CLIENT_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

async function defineFor(mode: string, command: "serve" | "build"): Promise<unknown> {
  const previous = process.env.CADRE_OFFICIAL_RELAY_URL;
  delete process.env.CADRE_OFFICIAL_RELAY_URL;
  try {
    const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, command, mode);
    return JSON.parse(config.define?.CADRE_OFFICIAL_RELAY_URL as string);
  } finally {
    if (previous !== undefined) process.env.CADRE_OFFICIAL_RELAY_URL = previous;
  }
}

describe("the relay offered as official", () => {
  it("is the dev server's own origin when vite is serving in development", async () => {
    // `pnpm dev`, and therefore `tauri dev` (its beforeDevCommand is that script). The dev
    // server's own origin rather than a service port, because `server.proxy` path-splits there
    // to cadre-api and cadre-relay the way caddy does -- devGateway.test.ts holds that table to
    // the Caddyfile's. Naming either service directly cannot work: 8790 serves no `/version` and
    // neither service emits CORS headers, so the fetch is refused before it reaches Go.
    await expect(defineFor("development", "serve")).resolves.toBe("http://localhost:3000");
  });

  it("is empty in a release build, so no shipped app points at localhost", async () => {
    await expect(defineFor("production", "build")).resolves.toBe("");
  });

  it("is empty in the web build", async () => {
    await expect(defineFor("web", "build")).resolves.toBe("");
  });

  it("is empty in a build that merely calls itself development", async () => {
    // `vite build --mode development` is an artifact, not a dev server, and an artifact that
    // preselects a loopback origin is one any local process can answer -- with the right
    // `/version` body it is then handed the password. Worse here than for a service port: the
    // origin is the *app's own*, which in a packaged app is served by Tauri and has no proxy
    // behind it at all. The mode alone cannot tell the two apart, so the command is in the test.
    await expect(defineFor("development", "build")).resolves.toBe("");
  });

  it("is empty under vitest, whose mode is neither", async () => {
    // The guard that keeps the dev default out of unit tests. `RelayStep` selects the official
    // radio by default when one exists, so a default leaking in here would silently retarget the
    // probe in every test that types a relay URL instead of clicking that radio.
    await expect(defineFor("test", "serve")).resolves.toBe("");
  });

  it("is set by the workflow that builds the installer we ship", () => {
    /*
     * The empty default is correct for a fork and wrong for us, and nothing in the app can tell
     * the difference -- so the distinction lives in the distribution build. Every installer built
     * before it was added shipped the hidden-option branch: a first-run user met an empty box with
     * no way to know what to type, which is the bug this whole change exists to end. Deleting the
     * load step would restore that silently, with no test failing and no installer looking any
     * different.
     *
     * The value is written once, in packages/client/distribution.env (#748), and installer.yml
     * loads that file into the job environment in a step *before* `Build installer`, which is
     * where `tauri build` reads it from.
     */
    const distribution = readFileSync(resolve(CLIENT_ROOT, "distribution.env"), "utf8");
    const value = /^CADRE_OFFICIAL_RELAY_URL=(\S*)$/m.exec(distribution);
    expect(value, "distribution.env sets no CADRE_OFFICIAL_RELAY_URL").not.toBeNull();
    // https, because probeRelay refuses cleartext to anything that is not loopback -- an http
    // value here would ship an option that cannot be used.
    expect(value![1]).toMatch(/^https:\/\/[^/?#]+$/);

    const workflow = readFileSync(
      resolve(CLIENT_ROOT, "..", "..", ".github", "workflows", "installer.yml"),
      "utf8",
    );
    const build = /^ {6}- name: Build installer$/m.exec(workflow);
    expect(build, "installer.yml has no `Build installer` step").not.toBeNull();
    // Comment lines are dropped first, so a commented-out load does not count; the command has to
    // be a real line that appends the file's line to $GITHUB_ENV, in a step with no `if:`.
    const steps = workflow
      .slice(0, build!.index)
      .split(/^ {6}- name: /m)
      .map((step) => step.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n"));
    const loads = steps.some(
      (step) =>
        !/^ {8}if:/m.test(step) &&
        /^\s*grep\b.*packages\/client\/distribution\.env.*\$GITHUB_ENV/m.test(step),
    );
    expect(loads, "no step before `Build installer` loads distribution.env into $GITHUB_ENV").toBe(true);
  });

  it("is whatever the build environment names, in every mode", async () => {
    const previous = process.env.CADRE_OFFICIAL_RELAY_URL;
    process.env.CADRE_OFFICIAL_RELAY_URL = "https://relay.example.org";
    try {
      for (const [mode, command] of [["development", "serve"], ["production", "build"]] as const) {
        const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, command, mode);
        expect(JSON.parse(config.define?.CADRE_OFFICIAL_RELAY_URL as string)).toBe(
          "https://relay.example.org",
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CADRE_OFFICIAL_RELAY_URL;
      else process.env.CADRE_OFFICIAL_RELAY_URL = previous;
    }
  });
});
