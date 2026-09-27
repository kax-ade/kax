import { DEFAULT_REGISTRY_URL } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { createRegistryClient } from "./registryClient.js";
import { parseRegistryUrl } from "./registryUrl.js";

describe("parseRegistryUrl", () => {
  it("accepts the default the setting starts at", () => {
    expect(parseRegistryUrl(DEFAULT_REGISTRY_URL)).toEqual({ ok: true, url: DEFAULT_REGISTRY_URL });
  });

  it("trims what was pasted", () => {
    expect(parseRegistryUrl("  https://registry.example \n")).toEqual({ ok: true, url: "https://registry.example" });
  });

  it("admits a loopback dev registry over http", () => {
    expect(parseRegistryUrl("http://localhost:8792")).toEqual({ ok: true, url: "http://localhost:8792" });
  });

  it.each([
    ["", "empty"],
    ["   ", "empty"],
    ["file:///etc/passwd", "scheme"],
    ["ftp://registry.example", "scheme"],
    ["registry.example", "unparsable"],
    ["https://user:pw@registry.example", "unparsable"],
    ["https://registry.example?x=1", "unparsable"],
    ["https://registry.example#frag", "unparsable"],
    [`https://registry.example/${"a".repeat(2100)}`, "tooLong"],
  ])("refuses %j as %s", (raw, reason) => {
    expect(parseRegistryUrl(raw)).toEqual({ ok: false, reason });
  });

  /**
   * The fence this file exists for: a value the setting stores must be one the client can address.
   * The two grammars live in different files, so their agreement is a test rather than a comment.
   */
  it.each([
    DEFAULT_REGISTRY_URL,
    "http://localhost:8792",
    "https://registry.example/",
    "https://registry.example:8443/base",
  ])("gives %s a client that can build URLs", (raw) => {
    const parsed = parseRegistryUrl(raw);
    expect(parsed.ok).toBe(true);
    const client = createRegistryClient((parsed as { url: string }).url);
    expect(client.baseUrl).toBeDefined();
    expect(client.catalogIconUrl("cadre.asset-studio")).toContain("/registry/v1/plugins/");
  });
});
