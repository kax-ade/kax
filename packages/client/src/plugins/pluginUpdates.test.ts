import type { MachinePluginStateMsg, PluginCatalogEntryMsg } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { compareVersions, enginesAdmit, updatesFor } from "./pluginUpdates.js";

const DAEMON = "0.2.0";

/** One roster entry: a manifest, and — unless `source` is omitted — the package it came from. */
function installed(options: {
  id?: string;
  version: string;
  source?: "bundled" | "registry" | "url" | "path";
}): MachinePluginStateMsg {
  const id = options.id ?? "cadre.asset-studio";
  return {
    manifest: {
      id,
      name: "Asset Studio",
      version: options.version,
      engines: { cadre: "*" },
      permissions: [],
      contributions: [],
    },
    enabled: true,
    ...(options.source === undefined ? {} : {
      installed: {
        version: options.version,
        source: options.source,
        installedAt: "2026-09-01T00:00:00Z",
        platform: "any" as const,
      },
    }),
  };
}

function entry(options: { id?: string; version: string; cadre?: string }): PluginCatalogEntryMsg {
  return {
    id: options.id ?? "cadre.asset-studio",
    publisher: "cadre",
    displayName: "Asset Studio",
    latest: {
      version: options.version,
      engines: { cadre: options.cadre ?? "*" },
      publishedAt: "2026-09-08T00:00:00Z",
    },
  };
}

describe("compareVersions", () => {
  it("orders numerically rather than lexically", () => {
    // The case that catches string ordering, and the reason the Go side needed a sort key.
    expect(compareVersions("1.0.10", "1.0.9")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0", "10.0.0")).toBeLessThan(0);
  });

  it("puts a prerelease below its own release", () => {
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-beta")).toBeLessThan(0);
    expect(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.2")).toBeLessThan(0);
    // Numeric identifiers compare numerically; alphanumeric ones outrank numeric ones.
    expect(compareVersions("1.0.0-2", "1.0.0-10")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc", "1.0.0-2")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
  });

  it("calls equal versions equal", () => {
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.2.3-rc.1", "1.2.3-rc.1")).toBe(0);
  });
});

describe("enginesAdmit", () => {
  it.each([
    ["*", "0.2.0", true],
    [">=0.2.0", "0.2.0", true],
    [">=0.2.0", "0.1.9", false],
    [">=0.2.0", "1.0.0", true],
    ["^0.2", "0.2.7", true],
    ["^0.2", "0.3.0", false],
    ["^1.2.3", "1.9.0", true],
    ["^1.2.3", "2.0.0", false],
    ["^0.0.3", "0.0.3", true],
    ["^0.0.3", "0.0.4", false],
    ["~1.2", "1.2.9", true],
    ["~1.2", "1.3.0", false],
    ["=0.2.0", "0.2.0", true],
    ["=0.2.0", "0.2.1", false],
    [">=0.2.0, <0.4.0", "0.3.0", true],
    [">=0.2.0, <0.4.0", "0.4.0", false],
    ["1.2", "1.9.0", true],
    ["1.2", "2.0.0", false],
    ["0.2.*", "0.2.5", true],
    ["0.2.*", "0.3.0", false],
    /*
      A wildcard is `semver::Op::Wildcard`, **not** a spelling of the caret. `1.2.*` is the `1.2.x`
      line; `^1.2` is everything under `2.0.0`. Reading the first as the second made a `1.9.0`
      daemon look compatible with a package the daemon's own `VersionReq` rejects, which offers a
      *Get* whose only outcome is a refusal. Found by an independent review.
    */
    ["1.2.*", "1.2.9", true],
    ["1.2.*", "1.9.0", false],
    ["1.2.*", "1.3.0", false],
    ["^1.2", "1.9.0", true],
    ["1.*", "1.9.0", true],
    ["1.*", "2.0.0", false],
    ["1.x", "1.9.0", true],
    ["1.X", "2.0.0", false],
  ])("%s admits %s → %s", (range, daemon, admitted) => {
    expect(enginesAdmit(range, daemon)).toBe(admitted);
  });

  /** The Rust crate refuses a wildcard beside an operator, so admitting one would accept a range
   *  whose package the daemon will not load. */
  it.each([">=1.2.*", "^1.*", "~1.2.*", "=1.*", "<1.*"])("refuses %s, as the daemon's parser does", (range) => {
    expect(enginesAdmit(range, "1.2.0")).toBe(false);
  });

  /**
   * The daemon's own rule (`crates/cadred/src/plugins/packages.rs::engine_admits`): a range is a
   * compatibility floor, so the daemon's **release** version is what is matched. Without this a
   * tagged beta build would satisfy no range at all — not even `*` — and every plugin would vanish
   * from it the moment the tag went on.
   */
  it("matches a prerelease daemon as its release", () => {
    expect(enginesAdmit(">=0.2.0", "0.2.0-beta.1")).toBe(true);
    expect(enginesAdmit("*", "0.3.0-beta.1")).toBe(true);
  });

  /** A range this build cannot read admits nothing: the daemon would refuse the install anyway. */
  it("refuses a range it cannot parse", () => {
    expect(enginesAdmit("not a range", "0.2.0")).toBe(false);
    expect(enginesAdmit("", "0.2.0")).toBe(false);
    // The node-`semver` extensions the Rust crate does not read go with them, so the page never
    // offers a package whose manifest the daemon would refuse to load.
    expect(enginesAdmit("1.0.0 || 2.0.0", "1.0.0")).toBe(false);
  });

  /**
   * The other direction, and it is the opposite answer on purpose: an unreadable *daemon* version
   * says nothing about any package. `BUILD_VERSION` is `"dev"` in a bundle that bypassed Vite, and
   * failing closed there would empty the catalog of every button and blame the packages for it.
   */
  it("admits everything when the daemon's own version cannot be read", () => {
    expect(enginesAdmit(">=9.0.0", "dev")).toBe(true);
    expect(enginesAdmit(">=9.0.0", "")).toBe(true);
  });

  /**
   * And when there is no version to have: a machine across a relay advertises none, so the client
   * genuinely cannot judge. `undefined` must read as "no objection" -- the other direction hides a
   * release the remote daemon could have run. Raised by an independent review.
   */
  it("admits everything when the daemon's version is not knowable", () => {
    expect(enginesAdmit(">=9.0.0", undefined)).toBe(true);
    expect(updatesFor(
      [installed({ version: "1.0.0", source: "registry" })],
      [entry({ version: "2.0.0", cadre: ">=9.0.0" })],
      undefined,
    ).map((update) => update.to)).toEqual(["2.0.0"]);
  });
});

describe("updatesFor", () => {
  it("offers a newer registry version", () => {
    const updates = updatesFor([installed({ version: "1.0.9", source: "registry" })], [entry({ version: "1.0.10" })], DAEMON);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ pluginId: "cadre.asset-studio", from: "1.0.9", to: "1.0.10" });
  });

  it("is not an update when the newer version's engines exclude this daemon", () => {
    expect(updatesFor(
      [installed({ version: "1.0.0", source: "registry" })],
      [entry({ version: "2.0.0", cadre: ">=9.0.0" })],
      DAEMON,
    )).toEqual([]);
  });

  it("is not an update at equal versions", () => {
    expect(updatesFor(
      [installed({ version: "1.0.0", source: "registry" })],
      [entry({ version: "1.0.0" })],
      DAEMON,
    )).toEqual([]);
  });

  it("is not an update when the catalog is behind what is installed", () => {
    expect(updatesFor(
      [installed({ version: "1.1.0", source: "registry" })],
      [entry({ version: "1.0.0" })],
      DAEMON,
    )).toEqual([]);
  });

  it("offers an explicit registry update for a bundled package", () => {
    expect(updatesFor([installed({ version: "1.0.0", source: "bundled" })], [entry({ version: "2.0.0" })], DAEMON)).toHaveLength(1);
  });

  it.each(["cadre.claude", "cadre.codex", "cadre.gemini"])("does not offer an external replacement for %s", (id) => {
    const plugin = installed({ version: "1.0.0", source: "bundled" });
    expect(updatesFor([{ ...plugin, manifest: { ...plugin.manifest, id } }], [entry({ id, version: "2.0.0" })], DAEMON)).toEqual([]);
  });

  it.each(["url", "path"] as const)("never offers an update for a %s package", (source) => {
    expect(updatesFor(
      [installed({ version: "1.0.0", source })],
      [entry({ version: "2.0.0" })],
      DAEMON,
    )).toEqual([]);
  });

  /** A daemon that predates packages sends no `installed` at all; provenance unknown is not `registry`. */
  it("never offers an update for a roster entry with no provenance", () => {
    expect(updatesFor([installed({ version: "1.0.0" })], [entry({ version: "2.0.0" })], DAEMON)).toEqual([]);
  });

  it("does not offer a prerelease to a release install", () => {
    expect(updatesFor(
      [installed({ version: "1.0.0", source: "registry" })],
      [entry({ version: "1.1.0-beta.1" })],
      DAEMON,
    )).toEqual([]);
  });

  it("does offer a prerelease when what is installed is already one", () => {
    const updates = updatesFor(
      [installed({ version: "1.1.0-beta.1", source: "registry" })],
      [entry({ version: "1.1.0-beta.2" })],
      DAEMON,
    );
    expect(updates.map((update) => update.to)).toEqual(["1.1.0-beta.2"]);
  });

  it("ignores catalog rows for plugins this machine does not have", () => {
    expect(updatesFor(
      [installed({ version: "1.0.0", source: "registry" })],
      [entry({ id: "cadre.ui-studio", version: "3.0.0" })],
      DAEMON,
    )).toEqual([]);
  });

  /**
   * The version compared is the **package's**, not the manifest's. They agree for every package the
   * daemon installed, and `installed.version` is the one the registry pinned.
   */
  it("compares the installed package's version", () => {
    const plugin = installed({ version: "1.0.0", source: "registry" });
    const drifted: MachinePluginStateMsg = {
      ...plugin,
      installed: { ...plugin.installed!, version: "2.0.0" },
    };
    expect(updatesFor([drifted], [entry({ version: "2.0.0" })], DAEMON)).toEqual([]);
  });

  it("reports one entry per plugin, in catalog order", () => {
    const updates = updatesFor(
      [
        installed({ id: "cadre.a", version: "1.0.0", source: "registry" }),
        installed({ id: "cadre.b", version: "1.0.0", source: "registry" }),
      ],
      [entry({ id: "cadre.b", version: "1.1.0" }), entry({ id: "cadre.a", version: "1.1.0" })],
      DAEMON,
    );
    expect(updates.map((update) => update.pluginId)).toEqual(["cadre.b", "cadre.a"]);
  });
});
