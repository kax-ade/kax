import { describe, expect, it } from "vitest";
import { legalUrlsFor, officialKnownIssuesUrl, officialLegalUrls } from "./legalUrls.js";

describe("legal document URLs (#753)", () => {
  it("are the official relay's /privacy and /terms", () => {
    expect(officialLegalUrls("https://kax.example.com")).toEqual({
      privacy: "https://kax.example.com/privacy",
      terms: "https://kax.example.com/terms",
    });
  });

  it("drop any path or trailing slash the configured URL carries", () => {
    expect(officialLegalUrls("https://kax.example.com/relay/")?.terms).toBe("https://kax.example.com/terms");
  });

  it("do not exist in a build with no official relay", () => {
    expect(officialLegalUrls("")).toBeNull();
    expect(officialLegalUrls("   ")).toBeNull();
    expect(officialLegalUrls("not a url")).toBeNull();
  });

  it("apply to an account on the official relay", () => {
    expect(legalUrlsFor("https://kax.example.com/", "https://kax.example.com")?.privacy).toBe(
      "https://kax.example.com/privacy",
    );
  });

  it("do not apply to somebody else's relay", () => {
    expect(legalUrlsFor("https://relay.someone-else.test", "https://kax.example.com")).toBeNull();
    // Same host, different port: a different origin, and so a different service.
    expect(legalUrlsFor("https://kax.example.com:8443", "https://kax.example.com")).toBeNull();
    expect(legalUrlsFor("https://kax.example.com", "")).toBeNull();
  });
});

describe("the known-issues URL (#756)", () => {
  it("is the official relay's /known-issues, whatever path the configured URL carries", () => {
    expect(officialKnownIssuesUrl("https://kax.example.com")).toBe("https://kax.example.com/known-issues");
    expect(officialKnownIssuesUrl("https://kax.example.com/relay/")).toBe("https://kax.example.com/known-issues");
  });

  it("does not exist in a build with no official relay", () => {
    expect(officialKnownIssuesUrl("")).toBeNull();
    expect(officialKnownIssuesUrl("not a url")).toBeNull();
  });
});
