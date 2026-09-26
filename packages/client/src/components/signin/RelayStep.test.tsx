import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RelayStep } from "./RelayStep.js";

/**
 * What happens when the address a user typed is `http://`.
 *
 * It used to be a dead end -- "Use https://." -- and the addresses it dead-ended on were real:
 * a relay on a LAN, one behind a VPN, a staging box with no certificate yet. So it is now a
 * warning with a second button behind it, and these cases are about that second button being
 * a *decision* rather than a formality: nothing proceeds on the first click, the warning names
 * the risk in the words a non-expert needs, and everything the probe used to refuse for other
 * reasons it still refuses after the user says yes.
 */

/** A `fetch` that answers `/version` from a table, and records what was asked for. */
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

const CADRE = { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" };

function typeAndContinue(address: string): void {
  fireEvent.change(screen.getByLabelText("invite link or address"), { target: { value: address } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}

describe("RelayStep over http", () => {
  it("warns instead of refusing, and does not resolve on the first click", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "http://relay.test/version": CADRE });
    render(<RelayStep fetchImpl={fetch} onResolved={onResolved} />);

    typeAndContinue("http://relay.test");

    await screen.findByText("This connection is not encrypted");
    // The words that matter: a user has to be able to tell what is at risk without knowing
    // what TLS is. "Use https://." told them a rule; this tells them a consequence.
    expect(screen.getByRole("alert").textContent).toContain("your password");
    expect(screen.getByRole("alert").textContent).toContain("relay.test");
    expect(onResolved).not.toHaveBeenCalled();
  });

  it("joins on the second click, and hands on the cleartext origin unchanged", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "http://relay.test/version": CADRE });
    render(<RelayStep fetchImpl={fetch} onResolved={onResolved} />);

    typeAndContinue("http://relay.test");
    fireEvent.click(await screen.findByRole("button", { name: "Continue anyway" }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("http://relay.test"));
  });

  /*
   * The reason the second click re-probes rather than resolving the URL it was already holding.
   *
   * The first probe returns at the cleartext check, before the body is read, so at the moment
   * the warning is on screen nothing has established that the origin is a CADRE relay. Waving
   * the user through from there would join them to whatever answered.
   */
  it("still rejects a cleartext origin that is not a relay, after the user says yes", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "http://impostor.test/version": { hello: "world" } });
    render(<RelayStep fetchImpl={fetch} onResolved={onResolved} />);

    typeAndContinue("http://impostor.test");
    fireEvent.click(await screen.findByRole("button", { name: "Continue anyway" }));

    await screen.findByText("impostor.test answered, but it isn't a CADRE relay.");
    expect(onResolved).not.toHaveBeenCalled();
  });

  /*
   * Consent is about the address on screen, and these two are the ways it can stop being.
   *
   * Both came out of review rather than out of use, and both end the same way: a warning
   * naming one host while the form shows another, and a "Continue anyway" that joins the host
   * the user had already moved on from.
   */
  it("drops a probe that lands after the address was retyped", async () => {
    const onResolved = vi.fn();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const impl = (async (input: RequestInfo | URL) => {
      await held;
      return {
        ok: true,
        status: 200,
        url: String(input),
        json: async () => CADRE,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    render(<RelayStep fetchImpl={impl} onResolved={onResolved} />);

    typeAndContinue("http://old.test");
    fireEvent.change(screen.getByLabelText("invite link or address"), {
      target: { value: "http://new.test" },
    });
    release();

    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeDefined());
    expect(screen.queryByText("This connection is not encrypted")).toBeNull();
    expect(onResolved).not.toHaveBeenCalled();
  });

  /*
   * The radio-group sibling of this case moved to SignInDialog.test.tsx.
   *
   * There used to be a case here for a standing warning being dropped when the *official* radio
   * was selected instead. There is no radio now -- the official relay is the dialog's first
   * screen and this one is the detour reached from its footer -- so the same rule ("consent is
   * about the address on screen") is asserted one level up, where changing relay now happens.
   */
  it("drops a standing warning when the address is edited", async () => {
    const { fetch } = stubFetch({ "http://relay.test/version": CADRE });
    render(<RelayStep fetchImpl={fetch} onResolved={vi.fn()} />);

    typeAndContinue("http://relay.test");
    await screen.findByText("This connection is not encrypted");

    fireEvent.change(screen.getByLabelText("invite link or address"), {
      target: { value: "https://relay.test" },
    });

    expect(screen.queryByText("This connection is not encrypted")).toBeNull();
  });

  // https is still the default and the silent path: nothing about this change should put a
  // warning in front of a user who typed a perfectly ordinary address.
  it("says nothing at all about an https relay", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "https://relay.test/version": CADRE });
    render(<RelayStep fetchImpl={fetch} onResolved={onResolved} />);

    typeAndContinue("https://relay.test");

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("https://relay.test"));
    expect(screen.queryByText("This connection is not encrypted")).toBeNull();
  });

  // Loopback is every dev relay, and it never had the refusal in the first place.
  it("does not warn about loopback", async () => {
    const onResolved = vi.fn();
    const { fetch } = stubFetch({ "http://localhost:7878/version": CADRE });
    render(<RelayStep fetchImpl={fetch} onResolved={onResolved} />);

    typeAndContinue("http://localhost:7878");

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("http://localhost:7878"));
    expect(screen.queryByText("This connection is not encrypted")).toBeNull();
  });
});

// The focused button goes disabled while the relay is checked, so its busy label is announced too.
describe("RelayStep progress", () => {
  it("announces that it is checking while the request is in flight", async () => {
    let release!: () => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => {
      release = () => resolve(new Response(JSON.stringify(CADRE), { status: 200, headers: { "content-type": "application/json" } }));
    })) as unknown as typeof fetch;
    const onResolved = vi.fn();
    render(<RelayStep fetchImpl={fetchImpl} onResolved={onResolved} />);
    typeAndContinue("https://relay.example");
    await waitFor(() => expect(screen.getAllByRole("status").some((node) => node.textContent === "Checking...")).toBe(true));
    release();
    await waitFor(() => expect(onResolved).toHaveBeenCalled());
  });
});
