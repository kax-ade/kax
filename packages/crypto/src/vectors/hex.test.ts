import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "./hex.js";

describe("hex codecs (fixture-only, and that is exactly where a silent misread matters)", () => {
  it("round-trips the full byte range", () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) bytes[i] = i;
    expect(hexToBytes(bytesToHex(bytes))).toEqual(bytes);
  });

  it("rejects a pair with a trailing non-hex character instead of parsing its prefix", () => {
    // `Number.parseInt("2g", 16)` is 2, not NaN: it parses the longest valid *prefix*. A vector
    // input with one mistyped nibble would therefore be read as a different byte string and the
    // suite would pin the wrong bytes, green.
    expect(() => hexToBytes("2g")).toThrow(/invalid hex/);
    expect(() => hexToBytes("00ff2g00")).toThrow(/invalid hex/);
  });

  it("rejects whitespace, signs and radix prefixes that parseInt would otherwise accept", () => {
    for (const bad of [" 1", "+1", "-1", "0x", "1 "]) {
      expect(() => hexToBytes(bad), bad).toThrow(/invalid hex/);
    }
  });

  it("still rejects odd-length input", () => {
    expect(() => hexToBytes("abc")).toThrow(/odd-length hex/);
  });
});
