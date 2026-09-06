/**
 * What a file link in a transcript does when it is clicked, hovered, and when it cannot work.
 *
 * Small and separate for the reason `mention-badge.test.tsx` states: the suite shards by file. The
 * host is injected whole rather than seeded into a store — every rule under test here is about the
 * *link*, and a fake host is a smaller fixture than a session, a machine and two projects.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileLink, FileLinkProvider, resetVerifiedFiles, type FileLinkHost } from "./fileLinks.js";
import { parseFileRef } from "./filePaths.js";

function hostWith(overrides: Partial<FileLinkHost> = {}): FileLinkHost {
  return {
    machineId: "m-1",
    machineName: "workstation",
    scope: {
      cwd: "/work/cadre",
      roots: [{ kind: "project", path: "/work/cadre" }],
      pathStyle: "posix",
    },
    open: vi.fn(async () => {}),
    stat: vi.fn(async () => true),
    ...overrides,
  };
}

function mount(text: string, host: FileLinkHost | undefined) {
  const target = parseFileRef(text);
  if (target === undefined) throw new Error(`${text} is not a path by the grammar`);
  return render(
    <FileLinkProvider sessionId="s-1" host={host}>
      <FileLink target={target}>{text}</FileLink>
    </FileLinkProvider>,
  );
}

/** The link, by the handle the component hangs on it. */
function link(container: HTMLElement): HTMLElement {
  const found = container.querySelector<HTMLElement>("[data-cadre-file-link]");
  if (!found) throw new Error("no file link rendered");
  return found;
}

beforeEach(() => {
  resetVerifiedFiles();
});

describe("FileLink", () => {
  it("renders plain text when nothing could open the file", () => {
    // An archived conversation: no session in the store, so no machine to read from. A link that
    // could never open anything is worse than the text it replaced.
    const { container } = mount("src/App.tsx", undefined);
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.textContent).toBe("src/App.tsx");
  });

  it("opens the resolved absolute path on the session's machine", () => {
    const host = hostWith();
    const { container } = mount("src/App.tsx", host);
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/src/App.tsx", undefined);
  });

  it("passes a line and column through to the editor", () => {
    const host = hostWith();
    const { container } = mount("src/App.tsx:42:7", host);
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/src/App.tsx", {
      line: 42,
      column: 7,
    });
  });

  it("marks a file outside the project, and says where it is", () => {
    const { container } = mount("/tmp/scratch/report.md", hostWith());
    const anchor = link(container);
    expect(anchor.getAttribute("data-cadre-file-scope")).toBe("outside");
    expect(anchor.querySelector("[data-cadre-file-outside]")).not.toBeNull();
    // The mark is only honest if it names the folder and the machine - "outside this project" on
    // its own tells the reader less than the path already did.
    expect(anchor.getAttribute("title")).toContain("/tmp/scratch");
    expect(anchor.getAttribute("title")).toContain("workstation");
  });

  it("leaves a file inside the project unmarked", () => {
    const { container } = mount("src/App.tsx", hostWith());
    const anchor = link(container);
    expect(anchor.getAttribute("data-cadre-file-scope")).toBe("cwd");
    expect(anchor.querySelector("[data-cadre-file-outside]")).toBeNull();
  });

  it("verifies on hover, and mutes a file the machine does not have", async () => {
    const host = hostWith({ stat: vi.fn(async () => false) });
    const { container } = mount("src/gone.ts", host);
    const anchor = link(container);
    expect(anchor.hasAttribute("data-cadre-file-missing")).toBe(false);

    fireEvent.pointerEnter(anchor);
    await waitFor(() => expect(anchor.hasAttribute("data-cadre-file-missing")).toBe(true));
    expect(host.stat).toHaveBeenCalledWith("m-1", "/work/cadre/src/gone.ts");
    expect(anchor.getAttribute("title")).toContain("workstation");
  });

  it("keeps a missing file clickable, because a Write may have created it since", async () => {
    const host = hostWith({ stat: vi.fn(async () => false) });
    const { container } = mount("src/gone.ts", host);
    const anchor = link(container);
    fireEvent.pointerEnter(anchor);
    await waitFor(() => expect(anchor.hasAttribute("data-cadre-file-missing")).toBe(true));
    fireEvent.click(anchor);
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/src/gone.ts", undefined);
  });

  it("does not blame the file when the stat itself fails", async () => {
    const host = hostWith({ stat: vi.fn(async () => { throw new Error("transport died"); }) });
    const { container } = mount("src/App.tsx", host);
    const anchor = link(container);
    fireEvent.pointerEnter(anchor);
    await act(async () => {});
    expect(anchor.hasAttribute("data-cadre-file-missing")).toBe(false);
  });

  it("stats once for repeated hovers on the same path", async () => {
    const host = hostWith();
    const { container } = mount("src/App.tsx", host);
    const anchor = link(container);
    fireEvent.pointerEnter(anchor);
    await act(async () => {});
    fireEvent.pointerEnter(anchor);
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(1);
  });

  it("says why an open failed rather than doing nothing visible", async () => {
    const host = hostWith({
      open: vi.fn(async () => {
        throw new Error("Could not read /work/cadre/src on this machine.");
      }),
    });
    const { container } = mount("src/App.tsx", host);
    fireEvent.click(link(container));
    await waitFor(() =>
      expect(link(container).getAttribute("title")).toContain("Could not read"),
    );
  });

  it("renders a path it cannot resolve as text", () => {
    // No cwd, and a relative path: there is no base to join it to, and the daemon refuses a path
    // that is not fully qualified. Guessing one is exactly what that refusal exists to prevent.
    const host = hostWith({ scope: { cwd: "", roots: [], pathStyle: "posix" } });
    const { container } = mount("src/App.tsx", host);
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.textContent).toBe("src/App.tsx");
  });
});

describe("FileLinkProvider", () => {
  it("hands the host to every link below it", () => {
    const host = hostWith();
    render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "a.ts" }}>a.ts</FileLink>
        <FileLink target={{ path: "b.ts" }}>b.ts</FileLink>
      </FileLinkProvider>,
    );
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });
});
