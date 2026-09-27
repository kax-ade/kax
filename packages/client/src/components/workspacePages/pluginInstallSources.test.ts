import { describe, expect, it } from "vitest";
import { canInstallFromFile, describeSource, parseInstallUrl } from "./pluginInstallSources.js";

describe("describeSource", () => {
  it("names an archive by its file name and keeps the whole path as the detail", () => {
    expect(describeSource({ kind: "path", path: "C:\\Users\\dee\\Downloads\\asset-studio-1.2.0.tgz" }))
      .toEqual({ label: "asset-studio-1.2.0.tgz", detail: "C:\\Users\\dee\\Downloads\\asset-studio-1.2.0.tgz" });
    expect(describeSource({ kind: "path", path: "/home/dee/packages/hello-frame-1.0.0.tgz" }))
      .toEqual({ label: "hello-frame-1.0.0.tgz", detail: "/home/dee/packages/hello-frame-1.0.0.tgz" });
  });

  /** The path is shown whole: shortening it here would decide how much of it a reader may check. */
  it("never truncates the detail, however long the path", () => {
    const path = `/${"deep/".repeat(80)}cadre.asset-studio.tgz`;
    expect(describeSource({ kind: "path", path }).detail).toBe(path);
  });

  it("names a URL by its file name and keeps the whole URL as the detail", () => {
    expect(describeSource({ kind: "url", url: "https://example.com/dl/hello-frame-1.0.0.tgz?token=t" }))
      .toEqual({ label: "hello-frame-1.0.0.tgz", detail: "https://example.com/dl/hello-frame-1.0.0.tgz?token=t" });
  });

  /** Nothing recognisable in the path: the host is what a person checks instead of an empty label. */
  it("falls back to the host for a URL with no file name", () => {
    expect(describeSource({ kind: "url", url: "https://plugins.example.com/" }))
      .toEqual({ label: "plugins.example.com", detail: "https://plugins.example.com/" });
  });

  it("names a registry install by id and version, over the registry's base", () => {
    expect(describeSource({ kind: "registry", registry: "https://registry.example", pluginId: "cadre.asset-studio", version: "1.2.0" }))
      .toEqual({ label: "cadre.asset-studio@1.2.0", detail: "https://registry.example" });
  });
});

describe("parseInstallUrl", () => {
  it("accepts an http and an https URL, trimmed", () => {
    expect(parseInstallUrl("  https://example.com/p.tgz  ")).toEqual({ ok: true, url: "https://example.com/p.tgz" });
    expect(parseInstallUrl("http://example.com/p.tgz")).toEqual({ ok: true, url: "http://example.com/p.tgz" });
  });

  /**
   * The guard that matters, and the one `PluginInstallSourceUrl` carries for the same reason: the
   * daemon fetches this, so a scheme its fetch stack could resolve locally turns a download into a
   * read of the daemon's own disk.
   */
  it("refuses every scheme but http and https", () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/p.tgz", "data:text/plain,hi", "javascript:alert(1)"]) {
      expect(parseInstallUrl(url), url).toEqual({ ok: false, reason: "scheme" });
    }
  });

  it("refuses an empty or blank box, and a string that is not a URL at all", () => {
    expect(parseInstallUrl("")).toEqual({ ok: false, reason: "empty" });
    expect(parseInstallUrl("   ")).toEqual({ ok: false, reason: "empty" });
    expect(parseInstallUrl("example.com/p.tgz")).toEqual({ ok: false, reason: "unparsable" });
    expect(parseInstallUrl("https://")).toEqual({ ok: false, reason: "unparsable" });
  });

  /** Refused inline rather than by the daemon's parser after a round trip. */
  it("refuses a URL longer than the schema admits", () => {
    const long = `https://example.com/${"a".repeat(2048)}.tgz`;
    expect(parseInstallUrl(long)).toEqual({ ok: false, reason: "tooLong" });
    expect(parseInstallUrl(`https://example.com/${"a".repeat(2000)}.tgz`).ok).toBe(true);
  });

  /**
   * Kept, deliberately. The daemon strips userinfo and query before it writes `installed.json` --
   * that file is pasted into bug reports -- but the URL it has to *fetch* is the one with them, so
   * this side sends what works.
   */
  it("keeps userinfo and query, which the daemon strips only from what it records", () => {
    expect(parseInstallUrl("https://dee:secret@example.com/p.tgz?token=abc"))
      .toEqual({ ok: true, url: "https://dee:secret@example.com/p.tgz?token=abc" });
  });
});

describe("canInstallFromFile", () => {
  it("needs both the local machine and a host to open a dialog", () => {
    expect(canInstallFromFile(true, true)).toBe(true);
    expect(canInstallFromFile(true, false)).toBe(false);
    expect(canInstallFromFile(false, true)).toBe(false);
    expect(canInstallFromFile(false, false)).toBe(false);
  });
});
