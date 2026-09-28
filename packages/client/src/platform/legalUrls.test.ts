import { describe, expect, it } from "vitest";
import { legalUrlsFor, officialKnownIssuesUrl, officialLegalUrls } from "./legalUrls.js";

describe("legal document URLs (#753)", () => {
  it("are the official relay's /privacy and /terms", () => {
    expect(officialLegalUrls("https://cadre.example.com")).toEqual({
      privacy: "https://cadre.example.com/privacy",
      terms: "https://cadre.example.com/terms",
    });
  });

  it("drop any path or trailing slash the configured URL carries", () => {
    expect(officialLegalUrls("https://cadre.example.com/relay/")?.terms).toBe("https://cadre.example.com/terms");
  });

  it("do not exist in a build with no official relay", () => {
    expect(officialLegalUrls("")).toBeNull();
    expect(officialLegalUrls("   ")).toBeNull();
    expect(officialLegalUrls("not a url")).toBeNull();
  });

  it("apply to an account on the official relay", () => {
    expect(legalUrlsFor("https://cadre.example.com/", "https://cadre.example.com")?.privacy).toBe(
      "https://cadre.example.com/privacy",
    );
  });

  it("do not apply to somebody else's relay", () => {
    expect(legalUrlsFor("https://relay.someone-else.test", "https://cadre.example.com")).toBeNull();
    // Same host, different port: a different origin, and so a different service.
    expect(legalUrlsFor("https://cadre.example.com:8443", "https://cadre.example.com")).toBeNull();
    expect(legalUrlsFor("https://cadre.example.com", "")).toBeNull();
  });
});

describe("the known-issues URL (#756)", () => {
  it("is the official relay's /known-issues, whatever path the configured URL carries", () => {
    expect(officialKnownIssuesUrl("https://cadre.example.com")).toBe("https://cadre.example.com/known-issues");
    expect(officialKnownIssuesUrl("https://cadre.example.com/relay/")).toBe("https://cadre.example.com/known-issues");
  });

  it("does not exist in a build with no official relay", () => {
    expect(officialKnownIssuesUrl("")).toBeNull();
    expect(officialKnownIssuesUrl("not a url")).toBeNull();
  });
});
