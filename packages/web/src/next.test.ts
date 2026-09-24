import { describe, expect, it } from "vitest";
import { nextPath, safeNextPath } from "./next.js";

/**
 * `next=`, which is not an open redirect and was still a bug.
 *
 * `navigate` is `history.pushState`, and `pushState` refuses another origin with a `SecurityError`
 * -- so an off-origin `next` cannot take a user anywhere. What it did do is throw *after* the sign-in
 * succeeded, inside the `try` whose `catch` shows the failure sentence: the user was signed in and
 * told they were not (#751). These cases pin the refusal, and the pages' tests pin the ordering that
 * makes it matter.
 */
describe("safeNextPath", () => {
  it("keeps a path this app serves", () => {
    expect(safeNextPath("/device?user_code=ABCD-1234")).toBe("/device?user_code=ABCD-1234");
    expect(safeNextPath("/")).toBe("/");
    expect(safeNextPath("/login")).toBe("/login");
  });

  it("falls back to the welcome page for an absolute URL", () => {
    // The case that was reported: signed in, then shown "login failed".
    expect(safeNextPath("https://evil.example/steal")).toBe("/");
    expect(safeNextPath("http://127.0.0.1:8788/device")).toBe("/");
  });

  it("refuses a protocol-relative URL, which reads as absolute to the URL parser", () => {
    expect(safeNextPath("//evil.example/steal")).toBe("/");
    expect(safeNextPath("//evil.example")).toBe("/");
  });

  it("refuses a backslash, which the parser normalises to a separator", () => {
    // `/\evil.example` and `/\t/evil.example` both begin `//` once the parser is done with them.
    expect(safeNextPath("/\\evil.example")).toBe("/");
    expect(safeNextPath("/\t/evil.example")).toBe("/");
  });

  it("refuses a control character, which the parser strips before looking at the rest", () => {
    expect(safeNextPath("/\n/evil.example")).toBe("/");
    expect(safeNextPath("/\u0000/evil.example")).toBe("/");
  });

  it("refuses a javascript: URL and anything else without a leading slash", () => {
    expect(safeNextPath("javascript:alert(1)")).toBe("/");
    expect(safeNextPath("login")).toBe("/");
  });

  it("treats absent and empty as the welcome page", () => {
    expect(safeNextPath(null)).toBe("/");
    expect(safeNextPath(undefined)).toBe("/");
    expect(safeNextPath("")).toBe("/");
  });
});

describe("nextPath", () => {
  it("reads the parameter out of a query string", () => {
    expect(nextPath("?next=%2Fdevice%3Fuser_code%3DABCD-1234")).toBe("/device?user_code=ABCD-1234");
  });

  it("falls back when there is no parameter", () => {
    expect(nextPath("")).toBe("/");
    expect(nextPath("?email=a%40b.co")).toBe("/");
  });

  it("applies the same rule to the decoded value", () => {
    // Percent-encoding is not a way past the check: the value is *decoded* before it is judged.
    expect(nextPath("?next=https%3A%2F%2Fevil.example%2Fsteal")).toBe("/");
    expect(nextPath("?next=%2F%2Fevil.example")).toBe("/");
  });
});
