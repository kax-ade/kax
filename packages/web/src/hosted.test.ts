import { describe, expect, it } from "vitest";
import { isHostedRelay } from "./hosted.js";

describe("isHostedRelay", () => {
  it("is the official relay's own origin", () => {
    expect(isHostedRelay("https://kax.example.com", "https://kax.example.com")).toBe(true);
    expect(isHostedRelay("https://kax.example.com", "https://kax.example.com/")).toBe(true);
  });

  it("is not anybody else's gateway serving the same bundle", () => {
    expect(isHostedRelay("https://relay.someone-else.test", "https://kax.example.com")).toBe(false);
    expect(isHostedRelay("https://kax.example.com:8443", "https://kax.example.com")).toBe(false);
    expect(isHostedRelay("http://kax.example.com", "https://kax.example.com")).toBe(false);
  });

  it("is never true in a build with no official relay", () => {
    expect(isHostedRelay("https://kax.example.com", "")).toBe(false);
    expect(isHostedRelay("https://kax.example.com", "not a url")).toBe(false);
  });

  it("reads this page's origin and the build's relay by default", () => {
    // vitest.config.ts defines the official relay as jsdom's own origin.
    expect(location.origin).toBe("http://localhost:3000");
    expect(isHostedRelay()).toBe(true);
  });
});
