import { describe, expect, it } from "vitest";
import { encodeQr, qrSvgPath } from "./qrcode.js";

describe("qrcode", () => {
  it("encodes a relay verification URL with valid finder, timing, and dark-module patterns", () => {
    const url = "https://relay.example.com/device?user_code=ABCD2345";
    const qr = encodeQr(url);
    expect(qr.version).toBeGreaterThanOrEqual(3);
    expect(qr.size).toBe(qr.version * 4 + 17);

    // Top-left, top-right, and bottom-left 7x7 finder outer borders are dark,
    // 5x5 inner ring is light, 3x3 center is dark.
    const checkFinder = (top: number, left: number) => {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          const expected =
            dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
          expect(qr.modules[top + dr]![left + dc]).toBe(expected);
        }
      }
    };
    checkFinder(0, 0);
    checkFinder(0, qr.size - 7);
    checkFinder(qr.size - 7, 0);

    // Timing patterns alternate starting with dark at index 8.
    for (let i = 8; i < qr.size - 8; i++) {
      expect(qr.modules[6]![i]).toBe(i % 2 === 0);
      expect(qr.modules[i]![6]).toBe(i % 2 === 0);
    }

    // Fixed dark module at (4*version + 9, 8).
    expect(qr.modules[4 * qr.version + 9]![8]).toBe(true);
  });

  it("handles short and long URLs up to version 10 and places version 7+ alignment patterns on timing rows/cols", () => {
    expect(encodeQr("https://a.co").version).toBe(1);
    const longUrl = "https://relay.example.com/device?user_code=" + "A".repeat(75);
    const longQr = encodeQr(longUrl);
    expect(longQr.version).toBe(7);

    // Version 7 has alignment centers at [6, 22, 38]; (6, 22) and (22, 6) overlap timing lines
    // and must still render their 5x5 dark-border / light-ring / dark-center pattern.
    for (const [ar, ac] of [[6, 22], [22, 6], [22, 22]] as const) {
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          expect(longQr.modules[ar + dr]![ac + dc]).toBe(expected);
        }
      }
    }

    expect(() => encodeQr("")).toThrow(/empty/i);
    expect(() => encodeQr("x".repeat(250))).toThrow(/too long/i);
  });

  it("produces deterministic SVG paths with a 4-module quiet zone", () => {
    const a = encodeQr("https://relay.test/device?user_code=WXYZ6789");
    const b = encodeQr("https://relay.test/device?user_code=WXYZ6789");
    const svgA = qrSvgPath(a);
    const svgB = qrSvgPath(b);
    expect(svgA).toEqual(svgB);
    expect(svgA.viewBoxSize).toBe(a.size + 8);
    expect(svgA.path).toContain("M4,4h1v1h-1z");
  });
});
