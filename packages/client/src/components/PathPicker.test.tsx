import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { PathPicker } from "./PathPicker.js";

function stubController(overrides: Partial<any> = {}) {
  return {
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_m: string, path: string) => ({
      machineId: "m1", path, parent: path === "/" ? null : "/", entries: [
        { name: "alpha", path: `${path === "/" ? "" : path}/alpha`, isDir: true },
        { name: "beta.txt", path: `${path === "/" ? "" : path}/beta.txt`, isDir: false },
      ],
    })),
    addDaemonProject: vi.fn(),
    ...overrides,
  } as any;
}

describe("PathPicker", () => {
  it("loads home on open and lists dirs first", async () => {
    const controller = stubController();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => expect(controller.browseRoots).toHaveBeenCalledWith("m1", { signal: expect.anything() }));
    await waitFor(() => expect(screen.getByText("alpha")).toBeTruthy());
    // file is rendered but disabled in directory mode
    const beta = screen.getByText("beta.txt").closest("button")!;
    expect(beta.getAttribute("disabled")).not.toBeNull();
  });

  it("navigates into a directory on click", async () => {
    const controller = stubController();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => screen.getByText("alpha"));
    fireEvent.click(screen.getByText("alpha"));
    await waitFor(() =>
      expect(controller.browseDir).toHaveBeenCalledWith("m1", "/home/u/alpha", { signal: expect.anything() }),
    );
  });

  it("calls onSelect with the current path on Select", async () => {
    const controller = stubController();
    const onSelect = vi.fn();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" initialPath="/home/u" onSelect={onSelect} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => screen.getByText("alpha"));
    fireEvent.click(screen.getByRole("button", { name: /^select$/i }));
    expect(onSelect).toHaveBeenCalledWith("/home/u");
  });

  it("cancels the browse it abandoned, and the one it never rendered", async () => {
    // Never settles: the picker must not be waiting on it after the user moves on or leaves.
    const signals: AbortSignal[] = [];
    const controller = stubController({
      browseDir: vi.fn((_m: string, path: string, opts: { signal?: AbortSignal } = {}) => {
        if (opts.signal) signals.push(opts.signal);
        if (path === "/home/u") {
          return Promise.resolve({ machineId: "m1", path, parent: null, entries: [
            { name: "alpha", path: "/home/u/alpha", isDir: true },
          ] });
        }
        return new Promise(() => {});
      }),
    });
    const store = createSessionStore();
    const view = render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => screen.getByText("alpha"));
    fireEvent.click(screen.getByText("alpha"));          // starts a listing that never answers
    await waitFor(() => expect(signals).toHaveLength(2));
    view.unmount();                                       // closing the panel
    expect(signals[1].aborted).toBe(true);
  });

  it("shows an error when browseDir rejects", async () => {
    const controller = stubController({ browseDir: vi.fn(async () => { throw new Error("ENOENT not found"); }) });
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" initialPath="/x" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText(/ENOENT/)).toBeTruthy());
  });
});
