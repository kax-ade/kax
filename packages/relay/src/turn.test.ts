import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { turnCredential } from "./turn.js";

describe("turnCredential (4a)", () => {
  it("produces an expiry:id username and matching HMAC-SHA1 credential", () => {
    const now = 1_700_000_000_000; // fixed ms
    const cred = turnCredential("s3cr3t", "u-1", 3600, now);
    expect(cred.expiresAt).toBe(Math.floor(now / 1000) + 3600);
    expect(cred.username).toBe(`${cred.expiresAt}:u-1`);
    const expected = createHmac("sha1", "s3cr3t").update(cred.username).digest("base64");
    expect(cred.credential).toBe(expected);
  });
});
