import { createContext, useContext, useLayoutEffect, type JSX } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalOutlet, addPortal, createPortalSlot, resetPortalsForTests } from "./portals.js";

afterEach(() => {
  resetPortalsForTests();
  document.body.innerHTML = "";
});

/** A VS Code-owned node: created outside React and never rendered by it. */
function foreignNode(): HTMLElement {
  const element = document.createElement("div");
  element.setAttribute("data-foreign", "");
  document.body.append(element);
  return element;
}

describe("portal hosts", () => {
  it("renders into a node React never created", () => {
    const host = foreignNode();
    addPortal(host, <p>chat list</p>);

    render(<PortalOutlet />);

    expect(host.textContent).toBe("chat list");
  });

  // The pane-reuse case: the workbench assigns a live pane a different input, and
  // the content has to follow or the pane shows the previous session.
  it("retargets a live host in place", () => {
    const host = foreignNode();
    const handle = addPortal(host, <p>session A</p>);
    render(<PortalOutlet />);
    expect(host.textContent).toBe("session A");

    handle.update(<p>session B</p>);

    expect(host.textContent).toBe("session B");
  });

  // Disposal must land *before* the host leaves the document, or React keeps a
  // subtree mounted into detached DOM with its effects still running.
  it("unmounts synchronously on dispose", () => {
    const host = foreignNode();
    const handle = addPortal(host, <p>session A</p>);
    render(<PortalOutlet />);

    handle.dispose();

    expect(host.textContent).toBe("");
    expect(handle.key).toMatch(/^portal-/);
  });

  /*
    The plugin placeholder's failure: showing it commits synchronously, a layout effect in that
    commit reconciles the pane again, and the inner `show` adds a portal before the outer one has
    stored its handle. The outer handle must not be stored over the inner one, or `hide` disposes
    the wrong portal and a "Loading…" stays over the live frame.
  */
  it("keeps one portal per slot when a show re-enters during its own commit", () => {
    const host = foreignNode();
    const slot = createPortalSlot(host);
    render(<PortalOutlet />);
    let reentered = false;
    function Reenter() {
      useLayoutEffect(() => {
        if (reentered) return;
        reentered = true;
        slot.show(<p>loading</p>);
      });
      return <p>first</p>;
    }

    act(() => { slot.show(<Reenter />); });
    expect(host.textContent).toBe("loading");

    act(() => { slot.hide(); });
    expect(host.textContent).toBe("");
  });

  it("drops a show that a hide overtook during its commit", () => {
    const host = foreignNode();
    const slot = createPortalSlot(host);
    render(<PortalOutlet />);
    let reentered = false;
    function HideDuringCommit() {
      useLayoutEffect(() => {
        if (reentered) return;
        reentered = true;
        slot.hide();
      });
      return <p>stale</p>;
    }

    let shown = true;
    act(() => { shown = slot.show(<HideDuringCommit />); });

    expect(shown).toBe(false);
    expect(host.textContent).toBe("");
  });

  it("drops an update to a shown portal that a hide overtook during its commit", () => {
    const host = foreignNode();
    const slot = createPortalSlot(host);
    render(<PortalOutlet />);
    act(() => { slot.show(<p>loading</p>); });
    let reentered = false;
    function HideDuringCommit() {
      useLayoutEffect(() => {
        if (reentered) return;
        reentered = true;
        slot.hide();
      });
      return <p>stale</p>;
    }

    let shown = true;
    act(() => { shown = slot.show(<HideDuringCommit />); });

    // `true` would tell the pane to put the placeholder back over the live editor.
    expect(shown).toBe(false);
    expect(host.textContent).toBe("");
  });

  it("ignores update and dispose after disposal", () => {
    const host = foreignNode();
    const handle = addPortal(host, <p>gone</p>);
    render(<PortalOutlet />);
    handle.dispose();

    handle.update(<p>back</p>);
    handle.dispose();

    expect(host.textContent).toBe("");
  });

  it("keeps several hosts independent", () => {
    const chats = foreignNode();
    const projects = foreignNode();
    addPortal(chats, <p>chats</p>);
    const second = addPortal(projects, <p>projects</p>);
    render(<PortalOutlet />);

    second.dispose();

    expect(chats.textContent).toBe("chats");
    expect(projects.textContent).toBe("");
  });

  /**
   * The load-bearing property, and the one the first draft of the design had
   * backwards: context *does* cross a portal, because the portal stays in the
   * React tree while its DOM lands elsewhere. That is exactly why a session pane
   * inside VS Code's editor part can use `useController()` - and why the
   * alternative (a second `createRoot` per pane with every provider re-supplied)
   * was rejected.
   */
  it("keeps context available inside the foreign node", () => {
    const Ctx = createContext("default");
    function Consumer() {
      return <span>{useContext(Ctx)}</span>;
    }
    const host = foreignNode();
    addPortal(host, <Consumer />);

    render(
      <Ctx.Provider value="from the provider">
        <PortalOutlet />
      </Ctx.Provider>,
    );

    expect(host.textContent).toBe("from the provider");
    expect(screen.queryByText("default")).toBeNull();
  });

  it("shows a host registered after the outlet already mounted", () => {
    const host = foreignNode();
    const { rerender } = render(<PortalOutlet />);

    addPortal(host, <p>late</p>);
    rerender(<PortalOutlet />);

    expect(host.textContent).toBe("late");
  });

  /**
   * One pane's failure must cost that pane and nothing else.
   *
   * A portal's DOM lives inside a VS Code-owned node, but its React subtree is a child of this
   * outlet, which is a child of `AppShell`, which is the root's only child. So before the boundary
   * a throw in one transcript unmounted the whole application - taking the `WorkbenchPart` wrappers
   * with it and tearing VS Code's sidebar and editor part out of the document.
   */
  describe("a portal whose content throws", () => {
    function Boom(): JSX.Element {
      throw new Error("transcript blew up");
    }

    it("does not take the other portals down with it", () => {
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      const bad = foreignNode();
      const good = foreignNode();
      addPortal(bad, <Boom />);
      addPortal(good, <p>the other session</p>);

      render(<PortalOutlet />);

      expect(good.textContent).toBe("the other session");
      quiet.mockRestore();
    });

    it("explains itself inside the pane that failed", () => {
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      const bad = foreignNode();
      addPortal(bad, <Boom />);

      render(<PortalOutlet />);

      // Inside the foreign node, not in the outlet: the outlet draws nothing of its own, so a
      // fallback rendered there would land in the shell's layout instead of in the failed pane.
      expect(bad.textContent).toContain("transcript blew up");
      quiet.mockRestore();
    });

    it("leaves the shell around it standing", () => {
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      const bad = foreignNode();
      addPortal(bad, <Boom />);

      render(
        <div>
          <p>the shell</p>
          <PortalOutlet />
        </div>,
      );

      expect(screen.getByText("the shell")).toBeDefined();
      quiet.mockRestore();
    });
  });
});
