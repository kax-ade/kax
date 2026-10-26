import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ErrorBoundary, describeError, installGlobalErrorReporting } from "./ErrorBoundary.js";
import type { JSX } from "react";

/**
 * React logs every caught error to `console.error` in addition to handing it to the boundary, and
 * so does the boundary itself. Silenced per test so a passing run is not a wall of red.
 */
function quietConsole() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
});

function Boom({ message = "kaboom" }: { message?: string }): JSX.Element {
  throw new Error(message);
}

describe("ErrorBoundary", () => {
  it("keeps the rest of the app on screen when a child throws", () => {
    // The defect: nothing in `src/` implemented `componentDidCatch`, so one bad render unmounted
    // the whole tree - and with it the React wrappers hosting VS Code's sidebar and editor parts.
    quietConsole();

    render(
      <div>
        <p>the shell</p>
        <ErrorBoundary label="this panel">
          <Boom />
        </ErrorBoundary>
      </div>,
    );

    expect(screen.getByText("the shell")).toBeDefined();
    expect(screen.getByRole("alert", { name: "this panel failed to render" })).toBeDefined();
  });

  it("states the reason rather than 'something went wrong'", () => {
    quietConsole();

    render(
      <ErrorBoundary>
        <Boom message="cannot read properties of undefined (reading 'seq')" />
      </ErrorBoundary>,
    );

    expect(screen.getByText("cannot read properties of undefined (reading 'seq')")).toBeDefined();
  });

  it("logs the error and the component stack, which is the only record in a packaged build", () => {
    const logged = quietConsole();
    const onError = vi.fn();

    render(
      <ErrorBoundary label="this panel" onError={onError}>
        <Boom />
      </ErrorBoundary>,
    );

    expect(onError).toHaveBeenCalledOnce();
    expect(logged.mock.calls.some((call) => String(call[0]).includes("[cadre] render failed in this panel"))).toBe(true);
  });

  it("offers a reload only where a reload is the answer", () => {
    quietConsole();

    const { unmount } = render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.queryByText("Reload")).toBeNull();
    unmount();

    render(
      <ErrorBoundary offerReload>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByText("Reload")).toBeDefined();
  });

  it("renders the children again after Try again", () => {
    quietConsole();
    let throwing = true;
    function Sometimes() {
      if (throwing) throw new Error("not yet");
      return <p>recovered</p>;
    }

    render(
      <ErrorBoundary>
        <Sometimes />
      </ErrorBoundary>,
    );
    throwing = false;
    fireEvent.click(screen.getByText("Try again"));

    expect(screen.getByText("recovered")).toBeDefined();
  });

  it("catches a throw that carries nothing at all", () => {
    // `throw undefined` is legal, and `undefined` is also the natural "nothing is wrong" value -
    // so a boundary that keys its fallback off the error itself renders the throwing child again.
    quietConsole();
    function ThrowsNothing(): JSX.Element {
      throw undefined;
    }

    render(
      <ErrorBoundary label="this panel">
        <ThrowsNothing />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert", { name: "this panel failed to render" })).toBeDefined();
  });

  it("describes a throw that is not an Error", () => {
    expect(describeError("plain string")).toBe("plain string");
    expect(describeError({ code: 42 })).toBe('{"code":42}');
    expect(describeError(new Error("boom"))).toBe("boom");
  });
});

describe("installGlobalErrorReporting", () => {
  /** A minimal event target, so the test does not fight jsdom's own window listeners. */
  function fakeTarget() {
    const listeners = new Map<string, EventListener[]>();
    return {
      addEventListener: (type: string, listener: EventListener) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.set(type, (listeners.get(type) ?? []).filter((l) => l !== listener));
      },
      fire: (event: Event) => {
        for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event);
      },
      count: (type: string) => (listeners.get(type) ?? []).length,
    };
  }

  function rejectionEvent(reason: unknown): Event {
    const event = new Event("unhandledrejection") as Event & { reason?: unknown };
    event.reason = reason;
    return event;
  }

  it("makes an unhandled rejection audible - there was no listener for these at all", () => {
    const target = fakeTarget();
    const log = vi.fn();

    installGlobalErrorReporting(target as never, log);
    target.fire(rejectionEvent(new Error("the daemon call failed")));

    expect(log).toHaveBeenCalledWith("[cadre] unhandled promise rejection:", expect.any(Error));
  });

  it("reports an uncaught error too", () => {
    const target = fakeTarget();
    const log = vi.fn();

    installGlobalErrorReporting(target as never, log);
    const event = new Event("error") as Event & { error?: unknown };
    event.error = new Error("boom");
    target.fire(event);

    expect(log).toHaveBeenCalledWith("[cadre] uncaught error:", expect.any(Error));
  });

  it("installs once per target, so HMR re-running the entry does not double-report", () => {
    const target = fakeTarget();
    const log = vi.fn();

    const dispose = installGlobalErrorReporting(target as never, log);
    installGlobalErrorReporting(target as never, log);
    target.fire(rejectionEvent("twice?"));

    expect(log).toHaveBeenCalledOnce();
    dispose();
    expect(target.count("unhandledrejection")).toBe(0);
  });
});

describe("ErrorBoundary diagnostics (#750)", () => {
  it("offers the bundle beside the error, with the error in it and its secrets masked", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { vi } = await import("vitest");
    const { ErrorBoundary } = await import("./ErrorBoundary.js");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = "fixture_token_0123456789abcdefABCDEF0123456789";
    function Boom(): never {
      throw new Error(`relay refused token=${token} reading /Users/alice/project`);
    }
    render(<ErrorBoundary label="this panel"><Boom /></ErrorBoundary>);

    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    const text = screen.getByLabelText<HTMLTextAreaElement>("diagnostics bundle").value;
    expect(text).toContain("error in this panel:");
    expect(text).toContain("relay refused");
    expect(text).not.toContain(token);
    expect(text).not.toContain("alice");
    expect(text).toContain("cadre daemon logs");
    quiet.mockRestore();
  });
});
