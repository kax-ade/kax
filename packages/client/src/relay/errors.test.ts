import { describe, expect, it } from "vitest";
import { describeRelayError, reachable, RelayFailure, relayFailure, RelayUnreachable } from "./errors.js";

/**
 * These use real `Response` objects on purpose. The REST wrappers are handed whatever
 * `fetch` returns, and a real `Response` always has `text()` — so the `text()` branch,
 * not the `json()` fallback the hand-rolled test fakes reach, is the production path.
 */
describe("relayFailure", () => {
  it("uses the relay's JSON error field as the reason", async () => {
    const res = new Response(JSON.stringify({ error: "not a workspace admin" }), { status: 403 });

    const error = await relayFailure("provisioning org recovery", res);

    expect(error.message).toBe(
      "provisioning org recovery failed (403): not a workspace admin. Your account does not have permission for this",
    );
  });

  it("falls back to the raw body when it is not the relay's JSON error shape", async () => {
    const res = new Response("upstream connect error", { status: 502 });

    const error = await relayFailure("fork", res);

    expect(error.message).toBe(
      "fork failed (502): upstream connect error. The relay is unavailable; try again in a moment",
    );
  });

  it("keeps JSON that carries no error field rather than dropping it", async () => {
    const res = new Response(JSON.stringify({ detail: "quota exhausted" }), { status: 429 });

    const error = await relayFailure("posting key grant", res);

    expect(error.message).toBe(
      `posting key grant failed (429): {"detail":"quota exhausted"}. Too many requests; wait a moment and retry`,
    );
  });

  it("still names the call and the status when the body is empty", async () => {
    const error = await relayFailure("getting archive", new Response("", { status: 418 }));

    expect(error.message).toBe("getting archive failed (418)");
  });

  it("gives advice alone when the relay sends no reason", async () => {
    const error = await relayFailure("getting archive", new Response("", { status: 401 }));

    expect(error.message).toBe("getting archive failed (401): Sign in to the relay again");
  });

  it("truncates a runaway body so the panel gets a message, not a page", async () => {
    const res = new Response("x".repeat(5_000), { status: 500 });

    const error = await relayFailure("getting archive contents", res);

    expect(error.message).toBe(
      `getting archive contents failed (500): ${"x".repeat(200)}. The relay is unavailable; try again in a moment`,
    );
  });

  it("truncates a runaway JSON error field too", async () => {
    const res = new Response(JSON.stringify({ error: "y".repeat(5_000) }), { status: 403 });

    const error = await relayFailure("getting archive", res);

    expect(error.message).toBe(
      `getting archive failed (403): ${"y".repeat(200)}. Your account does not have permission for this`,
    );
  });

  it("treats whitespace-only bodies as no reason at all", async () => {
    const error = await relayFailure("deleting org recovery", new Response("   \n ", { status: 403 }));

    expect(error.message).toBe("deleting org recovery failed (403): Your account does not have permission for this");
  });

  it("reads the json() body when the response has no text(), as the REST test fakes do", async () => {
    const fake = { status: 403, json: async () => ({ error: "forbidden" }) };

    const error = await relayFailure("listing guardian recovery shares", fake);

    expect(error.message).toBe(
      "listing guardian recovery shares failed (403): forbidden. Your account does not have permission for this",
    );
  });
});

/**
 * #1104: what a screen shows is decided by **where** a failure happened, not by its type. `fetch`
 * rejects with a `TypeError`, and so does code reading an answer it did not expect -- the review
 * reproduced one with a JSON `null` body on `DELETE /auth/account`. Only the first is "unreachable".
 */
describe("reachable and describeRelayError", () => {
  it("tags a fetch that rejected, keeping the browser's error as the cause", async () => {
    const offline = new TypeError("Failed to fetch");
    const failing = reachable(async () => {
      throw offline;
    });

    const thrown = await failing("https://relay.test/x").catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RelayUnreachable);
    expect((thrown as Error).cause).toBe(offline);
    expect(describeRelayError(thrown)).toBe("Could not reach the relay. Check your connection and try again.");
  });

  it("hands an answer through untouched, whatever its status", async () => {
    const answer = new Response("nope", { status: 500 });
    await expect(reachable(async () => answer)("https://relay.test/x")).resolves.toBe(answer);
  });

  it("never calls a TypeError from reading an answer a network failure", () => {
    let misread: unknown;
    try {
      const body = JSON.parse("null") as { error?: unknown };
      void body.error;
    } catch (err) {
      misread = err;
    }

    expect(misread).toBeInstanceOf(TypeError);
    expect(describeRelayError(misread)).toMatch(/^Something went wrong: /);
  });

  it("shows a relay's answered failure as it was written", async () => {
    const failure = await relayFailure("deleting the account", new Response("", { status: 500 }));

    expect(failure).toBeInstanceOf(RelayFailure);
    expect(describeRelayError(failure)).toBe(failure.message);
  });
});
