import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startArgs } from "../src/start-args.mjs";

/**
 * Every key the Rust side puts in the `start` frame reaches `Session#start`. The list is the one a
 * Rust test (`host_mjs_forwards_every_key_of_the_start_frame`) holds equal to what `start_frame`
 * builds, so a key added there and not here fails one side or the other.
 */
const KEYS = JSON.parse(readFileSync(new URL("./fixtures/start-frame-keys.json", import.meta.url), "utf8"));

describe("startArgs", () => {
  it.each(KEYS)("forwards %s", (key) => {
    const value = { sentinel: key };
    expect(startArgs({ [key]: value })[key]).toBe(value);
  });
});
