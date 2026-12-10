import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import type { StoreApi } from "zustand/vanilla";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore, type SessionState } from "../store/store.js";
import { MachineSection } from "./MachineSection.js";
import type { HostGroup } from "./session-list.js";
import { useMachineCollapse } from "./useMachineCollapse.js";

function noop(): Controller {
  return {} as unknown as Controller;
}

function host(machineId: string, sessionCount: number): HostGroup {
  return {
    machineId,
    name: `box-${machineId}`,
    online: true,
    sessions: Array.from({ length: sessionCount }, (_, i) => ({
      sessionId: `${machineId}-s${i}`,
      machineId,
      vendor: "claude" as const,
      cwd: "d:/repo",
      name: "",
      status: "running" as const,
      startedAt: "2026-06-24T10:00:00.000Z",
      lastSeq: -1,
      state: "alive" as const,
    })),
    paths: [],
    known: true,
    seeded: false,
  };
}

function persisted(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
}

/** The hook's own answer, plus a button that toggles it, with nothing else in the way. */
function Probe({ store, machineId, onToggle }: {
  store: StoreApi<SessionState>; machineId: string; onToggle?: (t: () => void) => void;
}) {
  return (
    <AppProvider value={{ store, controller: noop() }}>
      <Answer machineId={machineId} onToggle={onToggle} />
    </AppProvider>
  );
}

function Answer({ machineId, onToggle }: { machineId: string; onToggle?: (t: () => void) => void }) {
  const { collapsed, toggle } = useMachineCollapse(machineId);
  onToggle?.(toggle);
  return (
    <button type="button" onClick={toggle} data-testid={`fold-${machineId}`}>
      {collapsed ? "folded" : "open"}
    </button>
  );
}

describe("useMachineCollapse", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("reports a machine nothing has folded as expanded", () => {
    render(<Probe store={createSessionStore()} machineId="m-1" />);

    expect(screen.getByTestId("fold-m-1").textContent).toBe("open");
  });

  it("folds the machine it was asked about, and writes the fold to settings", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(<Probe store={store} machineId="m-1" />);

    await user.click(screen.getByTestId("fold-m-1"));

    expect(screen.getByTestId("fold-m-1").textContent).toBe("folded");
    expect(store.getState().collapsedMachines).toEqual({ "m-1": true });
    expect(persisted().collapsedMachines).toEqual({ "m-1": true });
  });

  it("unfolds again, and leaves no entry behind when it does", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(<Probe store={store} machineId="m-1" />);

    await user.click(screen.getByTestId("fold-m-1"));
    await user.click(screen.getByTestId("fold-m-1"));

    expect(screen.getByTestId("fold-m-1").textContent).toBe("open");
    expect(persisted().collapsedMachines).toEqual({});
  });

  /**
   * Two calls that land before React re-renders must still net out to one fold.
   *
   * `setMachineCollapsed` takes a target state, not a flip, and no-ops when the state already
   * matches -- so a `toggle` that computed its target from the rendered `collapsed` would have both
   * calls write `true`, the second one swallowed, and the machine left folded.
   */
  it("nets out to unfolded when toggled twice before a re-render", () => {
    const store = createSessionStore();
    let toggle = () => {};
    render(<Probe store={store} machineId="m-1" onToggle={(t) => { toggle = t; }} />);

    act(() => {
      toggle();
      toggle();
    });

    expect(store.getState().collapsedMachines).toEqual({});
    expect(screen.getByTestId("fold-m-1").textContent).toBe("open");
  });

  /** The whole point of persisting it: a machine folded away is still folded after a restart. */
  it("reads a fold written by a previous launch", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ collapsedMachines: { "m-1": true } }));

    render(<Probe store={createSessionStore()} machineId="m-1" />);

    expect(screen.getByTestId("fold-m-1").textContent).toBe("folded");
  });

  it("answers per machine rather than globally", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <Answer machineId="m-1" />
        <Answer machineId="m-2" />
      </AppProvider>,
    );

    await user.click(screen.getByTestId("fold-m-1"));

    expect(screen.getByTestId("fold-m-1").textContent).toBe("folded");
    expect(screen.getByTestId("fold-m-2").textContent).toBe("open");
  });

  /**
   * A user with six machines has six of these mounted, and `setMachineCollapsed` replaces the whole
   * `collapsedMachines` record on every click. Selecting that record would therefore re-render every
   * machine row - and each row mounts its sessions - whenever any one machine folds. The hook selects
   * a boolean instead, so a row only re-renders when its own answer changed.
   */
  it("does not re-render a machine when an unrelated machine folds", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    let renders = 0;

    function Counted() {
      renders += 1;
      useMachineCollapse("m-2");
      return <span data-testid="counted" />;
    }

    render(
      <AppProvider value={{ store, controller: noop() }}>
        <Answer machineId="m-1" />
        <Counted />
      </AppProvider>,
    );
    const before = renders;

    await user.click(screen.getByTestId("fold-m-1"));

    // Guard first: without this the case passes vacuously against a hook whose toggle does nothing.
    expect(screen.getByTestId("fold-m-1").textContent).toBe("folded");
    expect(renders).toBe(before);
  });
});

describe("MachineSection folding", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("hides the session rows once the chevron is clicked, and counts them instead", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <MachineSection host={host("m-1", 3)} addSlot={null}>
          <li data-testid="row">a session row</li>
        </MachineSection>
      </AppProvider>,
    );

    const chevron = screen.getByRole("button", { name: /collapse box-m-1/i });
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("row")).toBeDefined();

    await user.click(chevron);

    expect(screen.queryByTestId("row")).toBeNull();
    const folded = screen.getByRole("button", { name: /expand box-m-1/i });
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-tooltip-label="3 sessions"]')?.textContent).toBe("3");
  });

  it("renders the rows again when the machine is unfolded", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <MachineSection host={host("m-1", 1)} addSlot={null}>
          <li data-testid="row">a session row</li>
        </MachineSection>
      </AppProvider>,
    );

    await user.click(screen.getByRole("button", { name: /collapse box-m-1/i }));
    await user.click(screen.getByRole("button", { name: /expand box-m-1/i }));

    expect(screen.getByTestId("row")).toBeDefined();
  });

  /** A fold applied to the store from anywhere - not only from this chevron - reaches the section. */
  it("folds when the store says so without a click", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <MachineSection host={host("m-1", 2)} addSlot={null}>
          <li data-testid="row">a session row</li>
        </MachineSection>
      </AppProvider>,
    );

    act(() => store.getState().setMachineCollapsed("m-1", true));

    expect(screen.queryByTestId("row")).toBeNull();
  });
});
