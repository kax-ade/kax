import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkbenchHost,
  isWorkbenchStarted,
  markWorkbenchStarted,
  relayoutAll,
  resetWorkbenchHostForTests,
  trackPartSlot,
  workbenchHost,
} from "./host.js";

afterEach(() => {
  resetWorkbenchHostForTests();
  document.body.innerHTML = "";
});

/** jsdom reports 0 for every layout box, so a definite one has to be faked. */
function withBox(element: HTMLElement, width: number, height: number): HTMLElement {
  Object.defineProperty(element, "offsetWidth", { value: width, configurable: true });
  Object.defineProperty(element, "offsetHeight", { value: height, configurable: true });
  Object.defineProperty(element, "offsetTop", { value: 0, configurable: true });
  Object.defineProperty(element, "offsetLeft", { value: 0, configurable: true });
  return element;
}

function fakePart() {
  return {
    minimumWidth: 0,
    maximumWidth: Number.POSITIVE_INFINITY,
    minimumHeight: 0,
    maximumHeight: Number.POSITIVE_INFINITY,
    layout: vi.fn(),
    getContainer: () => undefined,
  };
}

describe("the workbench host", () => {
  // The single most consequential line in this change: every part stylesheet is
  // scoped under `.monaco-workbench` and nothing in the library ever adds it, so
  // getting this wrong renders every part unstyled with no error anywhere.
  it("classes the container monaco-workbench", () => {
    const host = createWorkbenchHost();
    expect(host.container.classList.contains("monaco-workbench")).toBe(true);
    expect(host.container.id).toBe("workbench");
  });

  // VS Code appends menus, dialogs and quick-pick into the container. React must
  // own strictly less than that, or the next render reconciles them away.
  it("puts React's root inside the container, not beside it", () => {
    const host = createWorkbenchHost();
    expect(host.root.id).toBe("root");
    expect(host.root.parentElement).toBe(host.container);
    expect(host.container.parentElement).toBe(document.body);
  });

  // index.html ships its own #root. Leaving it outside would put React's whole
  // tree beyond the reach of every workbench style.
  it("adopts an existing #root rather than creating a second one", () => {
    const existing = document.createElement("div");
    existing.id = "root";
    existing.textContent = "already here";
    document.body.append(existing);

    const host = createWorkbenchHost();

    expect(host.root).toBe(existing);
    expect(host.root.textContent).toBe("already here");
    expect(document.querySelectorAll("#root")).toHaveLength(1);
  });

  it("is idempotent, because both entry points and Vite HMR call it", () => {
    expect(createWorkbenchHost()).toBe(createWorkbenchHost());
    expect(workbenchHost()).toBe(createWorkbenchHost());
  });

  it("gives the container a definite box", () => {
    const { container } = createWorkbenchHost();
    // `layoutPart` measures offsetWidth/offsetHeight; an auto-height ancestor
    // chain resolves those to zero and the part never recovers.
    expect(container.style.position).toBe("fixed");
    expect(container.style.inset).toMatch(/^0(px)?$/);
    expect(container.style.overflow).toBe("hidden");
  });
});

describe("part slots", () => {
  it("lays the part out immediately, not on the observer's first callback", () => {
    createWorkbenchHost();
    const slot = withBox(document.createElement("div"), 320, 700);
    document.body.append(slot);
    const part = fakePart();

    trackPartSlot(slot, part, { dispose: () => {} });

    // A part that waits for the async first ResizeObserver notification renders
    // one frame at 0x0, which is visible as a flash.
    expect(part.layout).toHaveBeenCalledWith(320, 700, 0, 0);
  });

  it("re-lays-out every tracked slot on demand", () => {
    createWorkbenchHost();
    const sidebar = withBox(document.createElement("div"), 300, 700);
    const editor = withBox(document.createElement("div"), 900, 700);
    document.body.append(sidebar, editor);
    const sidebarPart = fakePart();
    const editorPart = fakePart();
    trackPartSlot(sidebar, sidebarPart, { dispose: () => {} });
    trackPartSlot(editor, editorPart, { dispose: () => {} });

    relayoutAll();

    expect(sidebarPart.layout).toHaveBeenCalledTimes(2);
    expect(editorPart.layout).toHaveBeenCalledTimes(2);
  });

  // The zero -> non-zero transition: a part mounted while its section is hidden
  // lays out at zero, and without a later relayout it stays there forever.
  it("picks up a slot that only gets a box after it was attached", () => {
    createWorkbenchHost();
    const slot = withBox(document.createElement("div"), 0, 0);
    document.body.append(slot);
    const part = fakePart();
    trackPartSlot(slot, part, { dispose: () => {} });
    expect(part.layout).toHaveBeenLastCalledWith(0, 0, 0, 0);

    withBox(slot, 300, 700);
    relayoutAll();

    expect(part.layout).toHaveBeenLastCalledWith(300, 700, 0, 0);
  });

  it("stops laying out and removes the slot when disposed", () => {
    createWorkbenchHost();
    const slot = withBox(document.createElement("div"), 300, 700);
    document.body.append(slot);
    const part = fakePart();
    const attached = { dispose: vi.fn() };

    trackPartSlot(slot, part, attached).dispose();
    relayoutAll();

    expect(attached.dispose).toHaveBeenCalledTimes(1);
    expect(slot.isConnected).toBe(false);
    expect(part.layout).toHaveBeenCalledTimes(1);
  });

  it("skips a slot that is no longer in the document", () => {
    createWorkbenchHost();
    const slot = withBox(document.createElement("div"), 300, 700);
    const part = fakePart();
    trackPartSlot(slot, part, { dispose: () => {} });
    part.layout.mockClear();

    relayoutAll();

    expect(part.layout).not.toHaveBeenCalled();
  });
});

describe("the started flag", () => {
  // This is what keeps every workbench-touching component renderable in jsdom:
  // false means "do not import the service graph".
  it("is false until initialize begins", () => {
    expect(isWorkbenchStarted()).toBe(false);
    markWorkbenchStarted();
    expect(isWorkbenchStarted()).toBe(true);
  });
});
