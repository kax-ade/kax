import { createContext, useContext } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PortalOutlet, addPortal, resetPortalsForTests } from "./portals.js";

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
});
