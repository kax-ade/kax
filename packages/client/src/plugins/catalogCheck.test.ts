import { describe, expect, it } from "vitest";
import { CATALOG_CHECK_INTERVAL_MS, shouldCheckCatalog, type PluginCatalogSnapshot } from "./catalogCheck.js";

const BASE = "https://registry.example";
const NOW = Date.parse("2026-09-09T12:00:00Z");
const ok: PluginCatalogSnapshot = { registryUrl: BASE, ok: true, entries: [] };
const failed: PluginCatalogSnapshot = {
  registryUrl: BASE,
  ok: false,
  error: { kind: "offline", message: "nothing answered" },
};

describe("shouldCheckCatalog", () => {
  it("checks when nothing is known this run, whatever the stored timestamp says", () => {
    expect(shouldCheckCatalog(undefined, new Date(NOW).toISOString(), BASE, NOW)).toBe(true);
  });

  it("does not check again inside the day", () => {
    const checkedAt = new Date(NOW - 60_000).toISOString();
    expect(shouldCheckCatalog(ok, checkedAt, BASE, NOW)).toBe(false);
  });

  it("checks once the day is up", () => {
    const checkedAt = new Date(NOW - CATALOG_CHECK_INTERVAL_MS).toISOString();
    expect(shouldCheckCatalog(ok, checkedAt, BASE, NOW)).toBe(true);
  });

  /** A failure is not retried on remount: reopening a page is not evidence a service recovered. */
  it("does not retry a refusal within the run", () => {
    expect(shouldCheckCatalog(failed, undefined, BASE, NOW)).toBe(false);
  });

  it("checks when the registry setting changed", () => {
    const checkedAt = new Date(NOW - 60_000).toISOString();
    expect(shouldCheckCatalog(ok, checkedAt, "https://other.example", NOW)).toBe(true);
    expect(shouldCheckCatalog(failed, checkedAt, "https://other.example", NOW)).toBe(true);
  });

  it("asks nothing when no registry is configured", () => {
    expect(shouldCheckCatalog(undefined, undefined, "", NOW)).toBe(false);
  });

  it.each([
    ["absent", undefined],
    ["unparseable", "not a date"],
  ])("checks when the stored timestamp is %s", (_name, checkedAt) => {
    expect(shouldCheckCatalog(ok, checkedAt, BASE, NOW)).toBe(true);
  });

  /** A clock that moved backwards must not switch the check off until the future catches up. */
  it("checks when the stored timestamp is in the future", () => {
    expect(shouldCheckCatalog(ok, new Date(NOW + 60_000).toISOString(), BASE, NOW)).toBe(true);
  });
});
