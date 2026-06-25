import { describe, it, expect } from "vitest";
import { hashPassword, verifyPassword } from "./password.js";

describe("password", () => {
  it("hashes and verifies a password (argon2id)", async () => {
    const hash = await hashPassword("hunter2-Long-enough");
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(hash, "hunter2-Long-enough")).toBe(true);
    expect(await verifyPassword(hash, "wrong")).toBe(false);
  });
  it("produces a fresh salt each call", async () => {
    const a = await hashPassword("samepass1");
    const b = await hashPassword("samepass1");
    expect(a).not.toBe(b);
    expect(await verifyPassword(a, "samepass1")).toBe(true);
    expect(await verifyPassword(b, "samepass1")).toBe(true);
  });
});
