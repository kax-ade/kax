import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RelayCheckStep } from "./RelayCheckStep.js";

/**
 * The screen that probes a relay nobody typed.
 *
 * Its whole reason to exist is that the probe **moved** rather than went away: the official relay
 * is baked in at build time, which makes it trustworthy and says nothing about whether it is
 * reachable, current, or reachable only in the clear. So these cases are about the probe still
 * happening (without a click), and about it being able to fail without stranding anyone — the
 * failure state is the one a user meets on a bad network, and it is the first thing the dialog
 * shows them.
 */

const CADRE = { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" };

/** A `fetch` that answers `/version` from a table, and counts what was asked for. */
function stubFetch(routes: Record<string, unknown>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const body = routes[url];
    return {
      ok: body !== undefined,
      status: body !== undefined ? 200 : 404,
      url,
      json: async () => body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

describe("RelayCheckStep", () => {
  it("probes on mount and resolves without anything being pressed", async () => {
    const onResolved = vi.fn();
    const { fetch, calls } = stubFetch({ "https://official.test/version": CADRE });

    render(<RelayCheckStep relayUrl="https://official.test" fetchImpl={fetch} onResolved={onResolved} />);

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("https://official.test"));
    // The point of the screen: the version gate the chooser's `Continue` used to run still runs.
    expect(calls).toContain("https://official.test/version");
  });

  it("names the relay it is contacting rather than showing a bare spinner", () => {
    // This is the first thing the dialog shows on the official path. "Checking..." over no
    // context reads as the app being slow; the host says what is being waited for.
    const held = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    render(<RelayCheckStep relayUrl="https://official.test" fetchImpl={held} onResolved={vi.fn()} />);

    expect(screen.getByRole("status").textContent).toContain("official.test");
  });

  it("is not a dead end when the probe refuses the relay", async () => {
    const onResolved = vi.fn();
    // 404 on `/version`: something is listening and it is not a relay, which is a different
    // sentence from "couldn't reach it" because it is a different problem.
    const { fetch } = stubFetch({});

    render(<RelayCheckStep relayUrl="https://official.test" fetchImpl={fetch} onResolved={onResolved} />);

    // The sentence names the host either way, because the remedy is out there rather than in here.
    await screen.findByText("official.test answered, but it isn't a CADRE relay.");
    expect(onResolved).not.toHaveBeenCalled();
    // And there is a way forward from it. Without this the official path would open on an error
    // with nothing on it to press.
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("re-probes when the retry is pressed, and succeeds if the relay came back", async () => {
    const onResolved = vi.fn();
    let up = false;
    const impl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      return {
        ok: up,
        status: up ? 200 : 503,
        url,
        json: async () => CADRE,
      } as unknown as Response;
    }) as unknown as typeof fetch;

    render(<RelayCheckStep relayUrl="https://official.test" fetchImpl={impl} onResolved={onResolved} />);
    await screen.findByRole("button", { name: "Try again" });

    up = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("https://official.test"));
  });

  /*
   * Cleartext is the one refusal with a way past it, and it has to survive the move.
   *
   * A relay handed in can be `http://` too -- `initialRelayUrl` carries whatever the user joined
   * in an earlier session, including a staging box with no certificate. Auto-probing must not
   * wave that through just because nobody typed it here.
   */
  it("still asks before contacting a cleartext relay it was handed", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "http://relay.internal/version": CADRE });

    render(<RelayCheckStep relayUrl="http://relay.internal" fetchImpl={fetch} onResolved={onResolved} />);

    await screen.findByText("This connection is not encrypted");
    expect(onResolved).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("http://relay.internal"));
  });

  it("probes once, not once per render", async () => {
    const onResolved = vi.fn();
    const { fetch, calls } = stubFetch({ "https://official.test/version": CADRE });

    const view = render(
      <RelayCheckStep relayUrl="https://official.test" fetchImpl={fetch} onResolved={onResolved} />,
    );
    await waitFor(() => expect(onResolved).toHaveBeenCalled());
    // A re-render with the same address is not a new question. Without the guard in the effect
    // this would climb with every keystroke elsewhere in the dialog.
    view.rerender(
      <RelayCheckStep relayUrl="https://official.test" fetchImpl={fetch} onResolved={onResolved} />,
    );

    expect(calls.filter((url) => url.endsWith("/version"))).toHaveLength(1);
  });

  /*
   * A once-only guard held in a ref, in a file whose sibling has already shipped that exact bug.
   *
   * `SignInDialog`'s `live` ref was inverted by StrictMode's rehearsal -- effect, cleanup, effect
   * -- and the symptom was silence: a sign-in that returned at its first line, with no error and
   * no step change. The guard here is the same shape, so it gets the same case. It is not enough
   * that the probe happen once; it has to happen at all.
   *
   * The assertion is that the chain *starts and finishes*, because failing, this looks like the
   * official relay hanging: "Contacting official.test..." forever, no error, nothing to press.
   *
   * Deliberately no request count. The rehearsal disowns its own probe and the second effect
   * starts another, so development pays for two -- as it does for every effect in the app. What
   * must not happen is *none*, which is what a `useRef` "already probed" guard produced here,
   * because the ref survives the replay and the cleanup that invalidated the first probe.
   */
  it("still probes after StrictMode has rehearsed the unmount", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "https://official.test/version": CADRE });

    render(
      <React.StrictMode>
        <RelayCheckStep relayUrl="https://official.test" fetchImpl={fetch} onResolved={onResolved} />
      </React.StrictMode>,
    );

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("https://official.test"));
  });

  /*
   * The answer to a question nobody is asking any more.
   *
   * `onResolved` belongs to the parent and outlives this screen, so a probe that lands after the
   * user has left it still moves the dialog. Asserted here as well as at the dialog level,
   * because this is the component whose lifetime is the guard.
   */
  it("drops an answer that arrives after it has been unmounted", async () => {
    const onResolved = vi.fn();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const impl = (async (input: RequestInfo | URL) => {
      await held;
      return {
        ok: true,
        status: 200,
        url: String(input),
        json: async () => CADRE,
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const view = render(
      <RelayCheckStep relayUrl="https://official.test" fetchImpl={impl} onResolved={onResolved} />,
    );
    view.unmount();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onResolved).not.toHaveBeenCalled();
  });
});

// A retry clears the failure at once, so the screen's own status line ("Contacting {host}") is what
// announces the new attempt - there is no disabled Retry left on screen to go unread.
describe("RelayCheckStep progress", () => {
  it("announces the retry through its status line", async () => {
    let calls = 0;
    let release!: () => void;
    const fetchImpl = vi.fn(() => {
      calls += 1;
      // The first probe fails, which puts "Try again" on screen; the retry is held open.
      if (calls === 1) return Promise.resolve(new Response("", { status: 500 }));
      return new Promise<Response>((resolve) => { release = () => resolve(new Response("", { status: 500 })); });
    }) as unknown as typeof fetch;
    render(<RelayCheckStep relayUrl="https://relay.test" fetchImpl={fetchImpl} onResolved={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByRole("status").some((node) => /relay\.test/.test(node.textContent ?? ""))).toBe(true));
    release();
    await screen.findByRole("button", { name: "Try again" });
  });
});
