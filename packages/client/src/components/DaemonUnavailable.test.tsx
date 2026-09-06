import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DaemonUnavailable } from "./DaemonUnavailable.js";

describe("DaemonUnavailable", () => {
  it("no-daemon explains the situation, shows the url and the cadre up command", () => {
    render(<DaemonUnavailable variant="no-daemon" url="ws://127.0.0.1:7878" onRetry={vi.fn()} />);

    expect(screen.getByText("No daemon reachable")).toBeDefined();
    const url = screen.getByText("ws://127.0.0.1:7878");
    expect(url.className).toMatch(/font-mono/);
    expect(screen.getByText("cadre up")).toBeDefined();
    expect(screen.getByLabelText("retry daemon connection")).toBeDefined();
  });

  // The web build has no local process to manage, so the terminal is not a worse answer there - it
  // is the only one, and an "Open settings" button would lead to a section that renders nothing.
  it("keeps the terminal hint where the app cannot manage a daemon", () => {
    render(
      <DaemonUnavailable
        variant="no-daemon"
        url="ws://127.0.0.1:7878"
        onRetry={vi.fn()}
        canManageDaemon={false}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText("cadre up")).toBeDefined();
    expect(screen.queryByLabelText("open daemon settings")).toBeNull();
  });

  // The contradiction this removes: `cadre up` sent the user to a terminal while a Start button
  // this app owns sat in the row underneath it.
  it("routes into settings instead of a terminal where the app can manage a daemon", () => {
    const onOpenSettings = vi.fn();
    render(
      <DaemonUnavailable
        variant="no-daemon"
        url="ws://127.0.0.1:7878"
        onRetry={vi.fn()}
        canManageDaemon
        onOpenSettings={onOpenSettings}
      />,
    );

    expect(screen.queryByText("cadre up")).toBeNull();
    // The hint names both moves the reader has here, and leads with the fact that the app already
    // tried (design 2026-09-06 §5.1): a panel that says "start it below" without saying an
    // automatic start had failed reads as though nothing had been attempted.
    expect(screen.getByText(/starts one by itself/)).toBeDefined();
    expect(screen.getByText(/under Connection/)).toBeDefined();
    fireEvent.click(screen.getByLabelText("open daemon settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    // Still the same panel: the URL that was tried, and Retry.
    expect(screen.getByText("ws://127.0.0.1:7878")).toBeDefined();
    expect(screen.getByLabelText("retry daemon connection")).toBeDefined();
  });

  it("failed shows the reason verbatim and never suggests starting another daemon", () => {
    render(
      <DaemonUnavailable
        variant="failed"
        url="ws://127.0.0.1:7878"
        reason="invalid url scheme"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText("Couldn't connect to the daemon")).toBeDefined();
    expect(screen.getByText("invalid url scheme")).toBeDefined();
    expect(screen.getByText("ws://127.0.0.1:7878")).toBeDefined();
    expect(screen.queryByText("cadre up")).toBeNull();
    expect(screen.queryByText("No daemon reachable")).toBeNull();
    expect(screen.getByLabelText("retry daemon connection")).toBeDefined();
  });

  it("Retry calls onRetry in both variants", () => {
    const onRetry = vi.fn();
    const { unmount } = render(<DaemonUnavailable variant="no-daemon" url="ws://x" onRetry={onRetry} />);
    fireEvent.click(screen.getByLabelText("retry daemon connection"));
    unmount();

    render(<DaemonUnavailable variant="failed" url="ws://x" reason="nope" onRetry={onRetry} />);
    fireEvent.click(screen.getByLabelText("retry daemon connection"));

    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  // §4.6.3: the companion bundled-daemon spec adds its "Start daemon" button through `actions`
  // and must not have to change anything inside this component.
  it("renders caller-supplied actions in both variants", () => {
    const { unmount } = render(
      <DaemonUnavailable
        variant="no-daemon"
        url="ws://x"
        onRetry={vi.fn()}
        actions={<button type="button">Start a daemon</button>}
      />,
    );
    expect(screen.getByRole("button", { name: "Start a daemon" })).toBeDefined();
    unmount();

    render(
      <DaemonUnavailable
        variant="failed"
        url="ws://x"
        reason="nope"
        onRetry={vi.fn()}
        actions={<button type="button">Start a daemon</button>}
      />,
    );
    expect(screen.getByRole("button", { name: "Start a daemon" })).toBeDefined();
  });
});

describe("DaemonUnavailable diagnosed", () => {
  // The variant comes from connection state, which cannot tell "no daemon here" from "a daemon
  // could not start". A port held by something else reads as the former, and `cadre up` would hit
  // the same port.
  it("drops the cadre up invitation once the caller has a diagnosis", () => {
    render(
      <DaemonUnavailable
        variant="no-daemon"
        url="ws://127.0.0.1:7878"
        onRetry={() => {}}
        diagnosed
        actions={<span>Port 7878 is in use by pid 4216</span>}
      />,
    );

    expect(screen.queryByText("cadre up")).toBeNull();
    expect(screen.getByText(/in use by pid 4216/)).toBeDefined();
    // The URL still shows: a mistyped setting has to explain itself either way.
    expect(screen.getByText("ws://127.0.0.1:7878")).toBeDefined();
  });

  it("keeps the invitation when nothing is diagnosed", () => {
    render(<DaemonUnavailable variant="no-daemon" url="ws://127.0.0.1:7878" onRetry={() => {}} />);

    expect(screen.getByText("cadre up")).toBeDefined();
  });
});
