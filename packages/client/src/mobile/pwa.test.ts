import { describe, expect, it } from "vitest";
import { isIos } from "./pwa.js";

const IPHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1";
const IPAD_AS_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";

describe("isIos", () => {
  it("is true for iPhone Safari", () => expect(isIos(IPHONE_SAFARI, 5)).toBe(true));
  // Since iOS 16.4 every iOS browser can Add to Home Screen from its Share menu.
  it("is true for Chrome on iOS", () => expect(isIos(IPHONE_CHROME, 5)).toBe(true));
  it("is true for iPadOS, which reports itself as a Mac with touch", () => expect(isIos(IPAD_AS_MAC, 5)).toBe(true));
  it("is false for a real Mac without touch", () => expect(isIos(IPAD_AS_MAC, 0)).toBe(false));
  it("is false for Android", () => expect(isIos(ANDROID_CHROME, 5)).toBe(false));
});
