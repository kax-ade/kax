/**
 * The floating toolbar on a file link (#1378, #1379, #1386): what it offers, where, and what each
 * button asks the daemon for. The daemon's own refusals are tested in Rust
 * (`crates/cadred/src/native_open_tests.rs`); these are about the client never *offering* what
 * cannot work, and never running a file without asking.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileLink,
  FileLinkProvider,
  resetMachineHomes,
  resetVerifiedFiles,
  useFileLinkHost,
  type FileLinkHost,
} from "./fileLinks.js";
import { nativeAvailability, type NativeFileActions } from "./fileActions.js";
import { ContentContextMenu } from "../ContentContextMenu.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { FsRequestError } from "../../fs/types.js";

function hostWith(native?: NativeFileActions): FileLinkHost {
  return {
    machineId: "m-1",
    machineName: "workstation",
    scope: { cwd: "/work/cadre", roots: [{ kind: "project", path: "/work/cadre" }], pathStyle: "posix" },
    open: vi.fn(async () => {}),
    stat: vi.fn(async () => true),
    ...(native === undefined ? {} : { native }),
  };
}

function nativeWith(overrides: Partial<NativeFileActions> = {}): NativeFileActions {
  return { reveal: vi.fn(async () => {}), open: vi.fn(async () => {}), ...overrides };
}

async function mountLink(host: FileLinkHost) {
  const view = render(
    <>
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/walk_loop.gif" }}>src/walk_loop.gif</FileLink>
      </FileLinkProvider>
      <ContentContextMenu />
    </>,
  );
  await waitFor(() => expect(view.container.querySelector("[data-cadre-file-link]")).not.toBeNull());
  // Right-click opens the context menu with the file actions (no floating hover toolbar).
  fireEvent.contextMenu(view.container.querySelector("[data-cadre-file-link]")!);
  await waitFor(() => expect(document.body.querySelector("[data-cadre-file-actions]")).not.toBeNull());
  return view;
}

function action(name: string): HTMLElement {
  const found = document.body.querySelector<HTMLElement>(`[data-cadre-file-action="${name}"]`);
  if (!found) throw new Error(`no ${name} action`);
  return found;
}

beforeEach(() => {
  resetVerifiedFiles();
  resetMachineHomes();
});

afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe("nativeAvailability", () => {
  it("hides the native actions without a desktop shell", () => {
    expect(nativeAvailability({ tauri: false, activeContextId: "local", localMachineId: "m-1", machineId: "m-1" })).toBe(
      "hidden",
    );
  });

  it("offers them for the local context's own machine, case-insensitively", () => {
    expect(nativeAvailability({ tauri: true, activeContextId: "local", localMachineId: "M-1", machineId: "m-1" })).toBe(
      "available",
    );
  });

  it("greys them out for another machine, for an unknown local machine, and over a relay", () => {
    expect(nativeAvailability({ tauri: true, activeContextId: "local", localMachineId: "m-1", machineId: "m-2" })).toBe(
      "elsewhere",
    );
    expect(nativeAvailability({ tauri: true, activeContextId: "local", localMachineId: undefined, machineId: "m-1" })).toBe(
      "elsewhere",
    );
    // The same machine through a relay: the command would travel over the relay, which the daemon refuses.
    expect(nativeAvailability({ tauri: true, activeContextId: "srv-1", localMachineId: "m-1", machineId: "m-1" })).toBe(
      "relay",
    );
  });
});

describe("FileLink context menu", () => {
  it("shows no floating hover icons, and opens the file actions only on right-click", async () => {
    const view = render(
      <>
        <FileLinkProvider sessionId="s-1" host={hostWith(nativeWith())}>
          <FileLink target={{ path: "src/a.ts" }}>src/a.ts</FileLink>
        </FileLinkProvider>
        <ContentContextMenu />
      </>,
    );
    await waitFor(() => expect(view.container.querySelector("[data-cadre-file-link]")).not.toBeNull());
    const link = view.container.querySelector("[data-cadre-file-link]")!;
    fireEvent.pointerEnter(link);
    fireEvent.focus(link);
    expect(document.body.querySelector("[data-cadre-file-actions]")).toBeNull();
    fireEvent.contextMenu(link);
    await waitFor(() => expect(document.body.querySelector("[data-cadre-file-actions]")).not.toBeNull());
  });

  it("keeps the default click on the link: it opens in Cadre, and so does the context menu's first item", async () => {
    const host = hostWith(nativeWith());
    const { container } = await mountLink(host);
    fireEvent.click(action("cadre"));
    fireEvent.click(container.querySelector("[data-cadre-file-link]")!);
    expect(host.open).toHaveBeenCalledTimes(2);
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/src/walk_loop.gif", undefined);
    expect(host.native!.reveal).not.toHaveBeenCalled();
  });

  it("shows the file in its folder and opens it with the default program, by its absolute path", async () => {
    const native = nativeWith();
    const { container } = await mountLink(hostWith(native));
    fireEvent.click(action("reveal"));
    fireEvent.contextMenu(container.querySelector("[data-cadre-file-link]")!);
    await waitFor(() => expect(document.body.querySelector("[data-cadre-file-actions]")).not.toBeNull());
    fireEvent.click(action("open"));
    expect(native.reveal).toHaveBeenCalledWith("/work/cadre/src/walk_loop.gif");
    expect(native.open).toHaveBeenCalledWith("/work/cadre/src/walk_loop.gif", false);
  });

  it("copies the absolute path", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await mountLink(hostWith(nativeWith()));
    await act(async () => {
      fireEvent.click(action("copy"));
    });
    expect(writeText).toHaveBeenCalledWith("/work/cadre/src/walk_loop.gif");
  });

  it("hides the native actions when the host has none (a browser tab)", async () => {
    await mountLink(hostWith(undefined));
    expect(document.body.querySelector('[data-cadre-file-action="reveal"]')).toBeNull();
    expect(document.body.querySelector('[data-cadre-file-action="open"]')).toBeNull();
    expect(document.body.querySelector('[data-cadre-file-action="copy"]')).not.toBeNull();
    expect(document.body.querySelector('[data-cadre-file-action="cadre"]')).not.toBeNull();
  });

  it("greys them out with the reason, and does nothing when pressed, for a file on another machine", async () => {
    const native = nativeWith({ unavailable: "workstation is not this computer" });
    await mountLink(hostWith(native));
    const reveal = action("reveal");
    expect(reveal.getAttribute("aria-disabled")).toBe("true");
    expect(reveal.getAttribute("aria-description")).toBe("workstation is not this computer");
    fireEvent.click(reveal);
    fireEvent.click(action("open"));
    expect(native.reveal).not.toHaveBeenCalled();
    expect(native.open).not.toHaveBeenCalled();
  });

  it("asks before running a file, and runs it only after the person agrees", async () => {
    const open = vi.fn(async (_path: string, allowExecutable: boolean) => {
      if (!allowExecutable) {
        throw new FsRequestError("opening this file with its default program would run it", {
          code: "EACCES",
          denied: "executable",
        });
      }
    });
    const native = nativeWith({ open });
    await mountLink(hostWith(native));
    await act(async () => {
      fireEvent.click(action("open"));
    });
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("walk_loop.gif");
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(document.querySelector("[data-cadre-file-run-accept]")!);
    });
    expect(open).toHaveBeenLastCalledWith("/work/cadre/src/walk_loop.gif", true);
  });

  it("can reveal instead of running", async () => {
    const native = nativeWith({
      open: vi.fn(async () => {
        throw new FsRequestError("would run", { code: "EACCES", denied: "executable" });
      }),
    });
    await mountLink(hostWith(native));
    await act(async () => {
      fireEvent.click(action("open"));
    });
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(screen.getByText("Show in folder instead"));
    });
    expect(native.reveal).toHaveBeenCalledWith("/work/cadre/src/walk_loop.gif");
    expect(native.open).toHaveBeenCalledTimes(1);
  });

  it("reports any other refusal on the link instead of asking", async () => {
    const native = nativeWith({
      reveal: vi.fn(async () => {
        throw new FsRequestError("path is not inside any root granted to this caller", {
          code: "EACCES",
          denied: "outside-roots",
        });
      }),
    });
    const { container } = await mountLink(hostWith(native));
    await act(async () => {
      fireEvent.click(action("reveal"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      container
        .querySelector("[data-cadre-file-link]")
        ?.closest("[data-tooltip-anchor]")
        ?.getAttribute("data-tooltip-label"),
    ).toContain("path is not inside any root");
  });
});

describe("FileLinkProvider's native actions", () => {
  function view(activeLocal: boolean, sessionMachine = "m-1", tauri = true) {
    if (tauri) (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const store = createSessionStore();
    store.getState().applyRegistryEvent(
      { type: "registry.machine.online", machine: { machineId: "m-1", name: "workstation", online: true } } as never,
      "local",
    );
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        {
          sessionId: "s-1", machineId: sessionMachine, vendor: "claude", cwd: "/work/cadre",
          name: "s", status: "running", startedAt: "2026-09-28T10:00:00Z", lastSeq: -1, state: "dead",
        },
      ],
    });
    if (!activeLocal) store.setState({ active: { contextId: "srv-1" } } as never);
    const openNative = vi.fn(async () => {});
    const controller = {
      browseRoots: vi.fn(async () => ({ home: "/home/you", roots: [], separator: "/" })),
      openNative,
    } as unknown as Controller;
    let seen: FileLinkHost | undefined;
    function Probe() {
      seen = useFileLinkHost();
      return null;
    }
    render(
      <AppProvider value={{ store, controller }}>
        <FileLinkProvider sessionId="s-1">
          <Probe />
        </FileLinkProvider>
      </AppProvider>,
    );
    return { host: () => seen, openNative };
  }

  it("sends fs.openNative for the session's machine with the session id, on the local machine", async () => {
    const { host, openNative } = view(true);
    expect(host()?.native?.unavailable).toBeUndefined();
    await host()!.native!.reveal("/work/cadre/a.png");
    await host()!.native!.open("/work/cadre/run.sh", true);
    expect(openNative).toHaveBeenCalledWith("m-1", "/work/cadre/a.png", { action: "reveal", sessionId: "s-1" });
    expect(openNative).toHaveBeenCalledWith("m-1", "/work/cadre/run.sh", {
      action: "open",
      sessionId: "s-1",
      allowExecutable: true,
    });
  });

  it("explains rather than offers for a session on another machine", () => {
    const { host } = view(true, "m-2");
    expect(host()?.native?.unavailable).toMatch(/not this computer/);
  });

  it("explains rather than offers when the local machine is reached through a relay", () => {
    const { host } = view(false);
    expect(host()?.native?.unavailable).toMatch(/local mode/);
  });

  it("offers nothing native without a desktop shell", () => {
    const { host } = view(true, "m-1", false);
    expect(host()).toBeDefined();
    expect(host()?.native).toBeUndefined();
  });
});
