// @vitest-environment node
//
// Not jsdom, because these cases pass signals across the `fetch` boundary and the default
// environment holds two unrelated implementations of them: `AbortController` comes from jsdom and
// `Request` from undici, so `new Request(url, { signal })` rejects a perfectly good signal as "not
// an instance of AbortSignal". That is a split-realm artefact of the test environment and nothing a
// browser can reproduce - node has one realm, which is the shape production actually has.
import { describe, it, expect, vi } from "vitest";
import { probeRelay } from "./version.js";
import { RELAY_REQUEST_TIMEOUT_MS, RelayTimeoutError, withRequestTimeout } from "./timeout.js";

/** A fetch that never answers, standing in for a relay whose port is bound but not serving. */
function silent(): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    })) as typeof fetch;
}

describe("withRequestTimeout", () => {
  it("fails a request nothing ever answers", async () => {
    const timed = withRequestTimeout(silent(), 5);
    await expect(timed("https://relay.test/org")).rejects.toBeInstanceOf(RelayTimeoutError);
  });

  it("names the wait rather than the abort", () => {
    // The message is what `probeRelay` reports as `detail` and what the retry notice shows, so
    // "signal is aborted without reason" - what the raw DOMException says - would be the user's
    // whole explanation. Constructed rather than awaited: asserting the default's wording through
    // a real timer would mean sleeping for the timeout it describes.
    expect(new RelayTimeoutError(RELAY_REQUEST_TIMEOUT_MS).message).toBe("no answer from the relay after 15s");
  });

  it("lets a prompt answer through untouched", async () => {
    const answered = vi.fn(async () => new Response("{}", { status: 200 }));
    const timed = withRequestTimeout(answered as unknown as typeof fetch, 5_000);
    expect((await timed("https://relay.test/org")).status).toBe(200);
  });

  it("stops counting once the response starts, so a long body is not aborted", async () => {
    /*
      The deadline is for silence, not for size. `GET /archives/{id}/contents` streams an archive
      that can outlast any sensible timeout, and a whole-request deadline would abort a download
      that is working. Resolving the fetch has to disarm it.
    */
    let signal: AbortSignal | undefined;
    const headersThenSilence = ((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    await withRequestTimeout(headersThenSilence, 5)("https://relay.test/archives/a/contents");
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(signal?.aborted).toBe(false);
  });

  it("still forwards a caller's abort after the headers have landed", async () => {
    /*
      The listener has to outlive the deadline it was registered beside. `GET /archives/{id}/contents`
      resolves as soon as the headers arrive and then streams for as long as the archive takes, and
      the body is still bound to this wrapper's controller - so a wrapper that unregistered the
      caller at the headers would leave the caller unable to stop a download it had just started.
    */
    let signal: AbortSignal | undefined;
    const headersThenStream = ((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    const caller = new AbortController();
    await withRequestTimeout(headersThenStream, 60_000)("https://relay.test/archives/a/contents", {
      signal: caller.signal,
    });
    expect(signal?.aborted).toBe(false);

    caller.abort();

    expect(signal?.aborted).toBe(true);
  });

  it("honours a signal carried by a Request rather than an init", async () => {
    // `fetch` takes a signal in two places, and passing our own on the init displaces both - so a
    // `Request`-carried signal has to be forwarded, not just deferred to.
    let signal: AbortSignal | undefined;
    const capture = ((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as typeof fetch;

    const caller = new AbortController();
    void withRequestTimeout(capture, 60_000)(
      new Request("https://relay.test/org", { signal: caller.signal }),
    );
    await Promise.resolve();
    caller.abort();

    expect(signal?.aborted).toBe(true);
  });

  it("reports a caller's abort as its own even when the rejection arrives after the deadline", async () => {
    /*
      The two are not mutually exclusive in time. A fetch that is slow to reject - trivially so
      when it is injected, which this signature exists to allow - can abort at the caller's request
      and settle after the deadline has passed. Reading the deadline flag alone would then tell the
      user the relay went quiet about a request the app itself cancelled.
    */
    const slowToReject = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          setTimeout(() => reject(new DOMException("aborted", "AbortError")), 20);
        });
      })) as typeof fetch;

    const caller = new AbortController();
    const pending = withRequestTimeout(slowToReject, 5)("https://relay.test/org", { signal: caller.signal });
    caller.abort();

    await expect(pending).rejects.not.toBeInstanceOf(RelayTimeoutError);
  });

  it("hands a caller's own abort back unchanged", async () => {
    // A cancelled request is not a relay that went quiet, and reporting one as the other would put
    // "no answer from the relay" on screen every time a user navigated away mid-request.
    const controller = new AbortController();
    const timed = withRequestTimeout(silent(), 10_000);
    const pending = timed("https://relay.test/org", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.not.toBeInstanceOf(RelayTimeoutError);
  });
});

describe("probeRelay against a relay that never answers", () => {
  it("reports it as unreachable instead of hanging", async () => {
    /*
      The bug this covers, end to end. A half-started stack - port bound by a container proxy, the
      process behind it not serving - accepts the connection and writes nothing. `probeRelay` has
      had an `unreachable` result all along and simply never reached it, so sign-in spun with no
      end state.
    */
    const probe = await probeRelay("https://relay.test", { fetchImpl: silent(), timeoutMs: 5 });
    expect(probe.kind).toBe("unreachable");
    expect(probe.kind === "unreachable" && probe.detail).toContain("no answer from the relay");
  });
});
