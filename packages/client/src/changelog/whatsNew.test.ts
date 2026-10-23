import { describe, expect, it } from "vitest";
import { decideWhatsNew } from "./whatsNew.js";
import { loadChangelog } from "./changelog.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";

const e = (version: string): ChangelogEntry => ({ version, date: "2026-10-01", markdown: `notes ${version}` });
const ENTRIES = [e("0.2.23"), e("0.2.22"), e("0.2.21"), e("0.2.20")];

describe("decideWhatsNew", () => {
  it("records silently on a fresh install", () => {
    expect(decideWhatsNew(undefined, "0.2.23", ENTRIES)).toEqual({ kind: "record" });
  });
  it("shows only the current notes to an existing user upgrading to the first build with this", () => {
    expect(decideWhatsNew(null, "0.2.23", ENTRIES)).toEqual({ kind: "show", entries: [ENTRIES[0]] });
  });
  it("shows every version since the last one seen, newest first, across skipped updates", () => {
    expect(decideWhatsNew("0.2.20", "0.2.23", ENTRIES)).toEqual({ kind: "show", entries: ENTRIES.slice(0, 3) });
  });
  it("does nothing on the same version or a downgrade", () => {
    expect(decideWhatsNew("0.2.23", "0.2.23", ENTRIES)).toEqual({ kind: "none" });
    expect(decideWhatsNew("0.2.23", "0.2.22", ENTRIES)).toEqual({ kind: "none" });
  });
  it("does nothing, keeping the unseen range for a later build, when the running version has no notes", () => {
    expect(decideWhatsNew("0.2.22", "0.2.24", [e("0.2.22")])).toEqual({ kind: "none" });
    expect(decideWhatsNew(null, "0.2.24", ENTRIES)).toEqual({ kind: "none" });
  });
  it("shows a skipped range that has gaps", () => {
    const entries = [e("0.2.23"), e("0.2.21")];
    expect(decideWhatsNew("0.2.20", "0.2.23", entries)).toEqual({ kind: "show", entries });
  });
  it("does nothing for a build that is not a release version", () => {
    expect(decideWhatsNew("0.2.22", "dev", ENTRIES)).toEqual({ kind: "none" });
  });
});

describe("loadChangelog", () => {
  it("bundles the repository's CHANGELOG.md with the current version in it", async () => {
    const entries = await loadChangelog();
    expect(entries.length).toBeGreaterThan(20);
    expect(entries.some((x) => x.version === "0.2.22")).toBe(true);
  });
});
