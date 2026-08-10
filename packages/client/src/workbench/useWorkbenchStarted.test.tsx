import { afterEach, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { markWorkbenchStarted, markWorkbenchStarting, resetWorkbenchHostForTests } from "./host.js";
import { useWorkbenchStarted } from "./useWorkbenchStarted.js";

afterEach(() => {
  resetWorkbenchHostForTests();
});

function Probe() {
  return <span data-testid="probe">{useWorkbenchStarted() ? "started" : "waiting"}</span>;
}

function value(): string {
  return screen.getByTestId("probe").textContent ?? "";
}

/**
 * The regression this hook exists for, at the unit level.
 *
 * The app's entry starts the workbench off the first-paint path, so a component mounts *before*
 * there is anything to talk to. Every VS Code-facing effect used to read `isWorkbenchStarted()` once
 * and return early on a no - and never run again, which left the sidebar and the editor parts empty
 * for the life of the page: a window with no chat list and no session in it, and no error anywhere.
 *
 * So what is asserted here is the *transition*, and the two cases where there must not be one.
 */
describe("useWorkbenchStarted", () => {
  it("flips to true when a start published before the mount finishes", async () => {
    let finish: () => void = () => {};
    markWorkbenchStarting(new Promise<void>((resolve) => { finish = resolve; }));

    render(<Probe />);
    // The whole point: the first render happens while the answer is still no.
    expect(value()).toBe("waiting");

    markWorkbenchStarted();
    finish();
    await waitFor(() => expect(value()).toBe("started"));
  });

  it("stays false for a start that failed, so the surfaces stay inert rather than hanging", async () => {
    // A start that never reached `initialize()` leaves the flag false, which is what tells a consumer
    // there is no service graph to wait on. The promise still settles.
    markWorkbenchStarting(Promise.reject(new Error("the chunk did not load")));

    render(<Probe />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(value()).toBe("waiting");
  });

  it("is true from the first render when the entry started the workbench before mounting", () => {
    // The scenarios entry, and the ordering the app itself used to have: nothing to wait for.
    markWorkbenchStarted();
    render(<Probe />);
    expect(value()).toBe("started");
  });

  it("stays false when nobody promised a start at all", async () => {
    // A component under jsdom test: no entry ran, so it must never reach for the service graph.
    render(<Probe />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(value()).toBe("waiting");
  });
});
