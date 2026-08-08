import { describe, it, expect } from "vitest";
import {
  PROTOCOL_MISMATCH_CLOSE_CODE,
  describeProtocolMismatch,
  isProtocolCompatible,
  parseProtocolVersion,
  protocolCompatibility,
} from "./version.js";

describe("parseProtocolVersion", () => {
  it("parses X.Y.Z", () => {
    expect(parseProtocolVersion("0.1.0")).toEqual({ major: 0, minor: 1, patch: 0 });
    expect(parseProtocolVersion(" 12.34.56 ")).toEqual({ major: 12, minor: 34, patch: 56 });
  });

  it("rejects anything that is not exactly three numeric fields", () => {
    for (const bad of ["", "1", "1.2", "1.2.3.4", "1.2.x", "v1.2.3", "1.2.3-rc1"]) {
      expect(parseProtocolVersion(bad)).toBeNull();
    }
  });
});

describe("protocolCompatibility — the 0.x rule", () => {
  it("treats identical versions as the same", () => {
    expect(protocolCompatibility("0.1.0", "0.1.0")).toBe("same");
  });

  it("treats a patch difference as compatible while 0.x", () => {
    expect(protocolCompatibility("0.1.0", "0.1.7")).toBe("patch-skew");
    expect(isProtocolCompatible("0.1.7", "0.1.0")).toBe(true);
  });

  it("treats a MINOR difference as incompatible while 0.x (semver's 0.x rule)", () => {
    expect(protocolCompatibility("0.1.0", "0.2.0")).toBe("incompatible");
    expect(isProtocolCompatible("0.1.0", "0.2.0")).toBe(false);
    expect(isProtocolCompatible("0.2.0", "0.1.9")).toBe(false);
  });

  it("treats a major difference as incompatible at any version", () => {
    expect(protocolCompatibility("0.1.0", "1.1.0")).toBe("incompatible");
    expect(protocolCompatibility("1.4.0", "2.4.0")).toBe("incompatible");
  });

  it("relaxes to same-major once past 1.0.0", () => {
    expect(protocolCompatibility("1.1.0", "1.2.0")).toBe("patch-skew");
    expect(isProtocolCompatible("1.0.0", "1.9.3")).toBe(true);
  });

  it("treats an unparsable version as incompatible rather than guessing", () => {
    expect(protocolCompatibility("0.1.0", "banana")).toBe("unparsable");
    expect(isProtocolCompatible("0.1.0", "banana")).toBe(false);
    expect(isProtocolCompatible("0.1.0", "")).toBe(false);
    // Even two peers reporting the *same* unparsable string: equality is not compatibility.
    expect(protocolCompatibility("banana", "banana")).toBe("unparsable");
    expect(isProtocolCompatible("banana", "banana")).toBe(false);
  });

  it("is symmetric", () => {
    const pairs: [string, string][] = [["0.1.0", "0.2.0"], ["0.1.0", "0.1.4"], ["1.0.0", "2.0.0"], ["0.1.0", "nope"]];
    for (const [a, b] of pairs) expect(isProtocolCompatible(a, b)).toBe(isProtocolCompatible(b, a));
  });
});

describe("refusal copy", () => {
  it("names both versions and the rule applied", () => {
    const text = describeProtocolMismatch("0.1.0", "0.2.0");
    expect(text).toContain("0.1.0");
    expect(text).toContain("0.2.0");
    expect(text).toContain("minor");
  });

  it("says so when a version could not be parsed at all", () => {
    expect(describeProtocolMismatch("0.1.0", "banana")).toContain("semver");
  });

  it("uses an application close code, so no network failure can produce it", () => {
    expect(PROTOCOL_MISMATCH_CLOSE_CODE).toBeGreaterThanOrEqual(4000);
    expect(PROTOCOL_MISMATCH_CLOSE_CODE).toBeLessThanOrEqual(4999);
  });
});
