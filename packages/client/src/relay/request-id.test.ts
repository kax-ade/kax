import { afterEach, describe, expect, it } from "vitest";
import { relayFailure } from "./errors.js";
import {
  lastFailedServerRequest,
  lastServerRequest,
  noteServerResponse,
  requestIdFromBody,
  resetServerRequestsForTest,
} from "./request-id.js";
import { withRequestTimeout } from "./timeout.js";

afterEach(() => resetServerRequestsForTest());

/**
 * #749: the relay's services stamp every response with `X-Request-Id` and every JSON error body
 * with `requestId`. A tester who can quote it lets an operator find the matching server log line;
 * #750's diagnostics bundle reads it from here.
 */
describe("server request ids", () => {
  it("puts the body's request id on the error a person reads, and records it", async () => {
    const res = new Response(JSON.stringify({ error: "not a workspace admin", requestId: "a1b2c3" }), {
      status: 403,
    });

    const error = await relayFailure("provisioning org recovery", res);

    expect(error.message).toBe(
      "provisioning org recovery failed (403): not a workspace admin. Your account does not have permission for this. Request id: a1b2c3",
    );
    expect(lastFailedServerRequest()).toMatchObject({ id: "a1b2c3", status: 403 });
    expect(lastServerRequest()?.id).toBe("a1b2c3");
  });

  it("falls back to the header when the body has no id (a proxy's page, a text/plain 404)", async () => {
    const res = new Response("upstream connect error", { status: 502, headers: { "X-Request-Id": "hdr-9" } });

    const error = await relayFailure("fork", res);

    expect(error.message).toMatch(/Request id: hdr-9$/);
    expect(lastFailedServerRequest()?.id).toBe("hdr-9");
  });

  it("prefers the body over the header, because the body is what a cross-origin page can read", async () => {
    const res = new Response(JSON.stringify({ error: "x", requestId: "from-body" }), {
      status: 500,
      headers: { "X-Request-Id": "from-header" },
    });

    await relayFailure("x", res);

    expect(lastFailedServerRequest()?.id).toBe("from-body");
  });

  it("says nothing about an id when the server sent none", async () => {
    const error = await relayFailure("fork", new Response("", { status: 404 }));

    expect(error.message).not.toMatch(/Request id/);
    expect(lastServerRequest()).toBeNull();
  });

  it("refuses an id that is not shaped like one of the servers' own", () => {
    expect(requestIdFromBody({ requestId: "<script>" })).toBe("");
    expect(requestIdFromBody({ requestId: "x".repeat(65) })).toBe("");
    expect(requestIdFromBody({ requestId: 42 })).toBe("");
    expect(requestIdFromBody(null)).toBe("");
    expect(requestIdFromBody({ requestId: "0123abcd-ef:9_." })).toBe("0123abcd-ef:9_.");
    expect(noteServerResponse({ status: 500, headers: new Headers({ "x-request-id": "a b" }) })).toBe("");
  });

  it("records every response through the session fetch, and keeps the last failure separately", async () => {
    const responses = [
      new Response("{}", { status: 500, headers: { "X-Request-Id": "failed-1" } }),
      new Response("{}", { status: 200, headers: { "X-Request-Id": "ok-2" } }),
    ];
    const fetchImpl = withRequestTimeout(async () => responses.shift()!);

    await fetchImpl("https://relay.example/a");
    await fetchImpl("https://relay.example/b");

    expect(lastServerRequest()).toMatchObject({ id: "ok-2", status: 200 });
    expect(lastFailedServerRequest()).toMatchObject({ id: "failed-1", status: 500 });
    expect(Number.isNaN(Date.parse(lastServerRequest()!.at))).toBe(false);
  });
});
