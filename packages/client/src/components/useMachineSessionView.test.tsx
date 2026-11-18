import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import type { StoreApi } from "zustand/vanilla";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore, type SessionState } from "../store/store.js";
import {
  DEFAULT_MACHINE_SESSION_VIEW,
  type MachineSessionSort,
  type MachineSessionView,
  type MachineSessionWindow,
} from "../store/machineSessionView.js";
import { MachineSection } from "./MachineSection.js";
import type { HostGroup } from "./session-list.js";
import { useMachineSessionView } from "./useMachineSessionView.js";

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

interface Setters {
  setSort: (sort: MachineSessionSort) => void;
  setWindow: (window: MachineSessionWindow) => void;
}

/** The hook's answer and both setters, with nothing else in the way. */
function Answer({ machineId, onSetters }: { machineId: string; onSetters?: (setters: Setters) => void }) {
  const { sort, window, setSort, setWindow } = useMachineSessionView(machineId);
  onSetters?.({ setSort, setWindow });
  return (
    <div>
      <span data-testid={`view-${machineId}`}>{`${sort}/${window}`}</span>
      <button type="button" data-testid={`month-${machineId}`} onClick={() => setWindow("1m")}>
        last month
      </button>
    </div>
  );
}

function Probe({ store, machineId }: { store: StoreApi<SessionState>; machineId: string }) {
  return (
    <AppProvider value={{ store, controller: noop() }}>
      <Answer machineId={machineId} />
    </AppProvider>
  );
}

describe("useMachineSessionView", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("starts a machine nobody has configured on all history", () => {
    render(<Probe store={createSessionStore()} machineId="m-1" />);

    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/all");
  });

  /**
   * The grouping is a third field beside the sort and the horizon, and it reaches the document.
   *
   * Regression test. `setMachineSessionView` short-circuits an idempotent write, and that guard was
   * written when a view was exactly `{ sort, window }` -- so a `groupBy`-only change from a machine
   * still at its defaults compared equal on both fields it knew about and was dropped before it was
   * ever written. A fresh machine is *by definition* at both defaults, which is the state every
   * reader is in the first time they open the menu, so folder grouping was unreachable for everyone
   * who had not already changed a sort or a horizon.
   */
  /**
   * **Every field reaches the document on its own**, without this test naming any of them.
   *
   * The idempotence guard in `setMachineSessionView` has swallowed a real change twice, the same way
   * both times: it compared a hand-written list of fields, and each field added to the view since --
   * `groupBy`, then `pageSize` -- was forgotten in it. The symptom is silent and identical, and it
   * lands on the worst case: a change to only the new field compares equal to what is held, the
   * write is skipped as a no-op, and the control does nothing on a machine still at its defaults,
   * which is every machine the first time anybody reaches for it.
   *
   * So this walks the default view's own keys and pushes each one to a value that is not its
   * default. A field added later is covered the moment it appears in `DEFAULT_MACHINE_SESSION_VIEW`,
   * which is what stops this rotting a third time -- the only upkeep is a value to change it to.
   */
  it("persists a change to any single field of the view", () => {
    const OTHER: { [K in keyof MachineSessionView]: MachineSessionView[K] } = {
      sort: "created",
      window: "1m",
      groupBy: "folder",
      pageSize: 25,
    };
    for (const key of Object.keys(DEFAULT_MACHINE_SESSION_VIEW) as (keyof MachineSessionView)[]) {
      localStorage.clear();
      const store = createSessionStore();
      const next = { ...DEFAULT_MACHINE_SESSION_VIEW, [key]: OTHER[key] };
      expect(next[key], `${key} needs a value that differs from its default`)
        .not.toEqual(DEFAULT_MACHINE_SESSION_VIEW[key]);

      act(() => store.getState().setMachineSessionView("m-1", next));

      expect(store.getState().machineSessionViews["m-1"], `${key} was swallowed by the guard`)
        .toEqual(next);
      expect(persisted().machineSessionViews, `${key} never reached the document`)
        .toEqual({ "m-1": next });
    }
  });

  it("writes a grouping chosen on an otherwise-default machine", () => {
    const store = createSessionStore();
    const folder = { sort: "activity" as const, window: "all" as const, groupBy: "folder" as const, pageSize: 10 as const };
    act(() => store.getState().setMachineSessionView("m-1", folder));
    expect(store.getState().machineSessionViews["m-1"]).toEqual(folder);
    expect(persisted().machineSessionViews).toEqual({ "m-1": folder });
  });

  it("writes a chosen horizon to settings, and leaves the sort beside it alone", async () => {
    const user = userEvent.setup();
    render(<Probe store={createSessionStore()} machineId="m-1" />);

    await user.click(screen.getByTestId("month-m-1"));

    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/1m");
    expect(persisted().machineSessionViews).toEqual({ "m-1": { sort: "activity", window: "1m", groupBy: "project", pageSize: 10 } });
  });

  /**
   * The setter takes a whole view, so writing one half means supplying the other.
   *
   * Both calls here land before React re-renders, so a `setSort` that closed over the *rendered*
   * window would send the stale one and quietly undo the click before it: pick last month, pick date
   * created, and the list snaps back to all time.
   */
  it("keeps a horizon chosen a moment earlier when the sort changes before a re-render", () => {
    let setters!: Setters;
    render(
      <AppProvider value={{ store: createSessionStore(), controller: noop() }}>
        <Answer machineId="m-1" onSetters={(s) => { setters = s; }} />
      </AppProvider>,
    );

    act(() => {
      setters.setWindow("1m");
      setters.setSort("created");
    });

    expect(screen.getByTestId("view-m-1").textContent).toBe("created/1m");
  });

  /** The document is rewritten whole on every write, so a default must not cost it an entry. */
  it("leaves no entry behind when a machine is set back to the default", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(<Probe store={store} machineId="m-1" />);

    await user.click(screen.getByTestId("month-m-1"));
    expect(persisted().machineSessionViews).toEqual({ "m-1": { sort: "activity", window: "1m", groupBy: "project", pageSize: 10 } });

    act(() => store.getState().setMachineSessionView("m-1", { ...DEFAULT_MACHINE_SESSION_VIEW }));

    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/all");
    expect(persisted().machineSessionViews).toEqual({});
  });

  /** The whole point of persisting it: a machine narrowed last week is still narrowed today. */
  it("reads a view written by a previous launch", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      machineSessionViews: { "m-1": { sort: "created", window: "1m" } },
    }));

    render(<Probe store={createSessionStore()} machineId="m-1" />);

    expect(screen.getByTestId("view-m-1").textContent).toBe("created/1m");
  });

  it("preserves an explicit saved week and defaults missing or invalid ranges to all time", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      machineSessionViews: {
        "week": { sort: "created", window: "7d" },
        "missing": { sort: "created" },
        "invalid": { sort: "created", window: "yesterday" },
      },
    }));
    const store = createSessionStore();
    expect(store.getState().machineSessionViews["week"]?.window).toBe("7d");
    expect(store.getState().machineSessionViews["missing"]?.window).toBe("all");
    expect(store.getState().machineSessionViews["invalid"]?.window).toBe("all");
  });

  /**
   * Per field rather than per entry, and per entry rather than per document.
   *
   * A build that adds a third sort and writes it here should cost the reader that sort, not the
   * horizon beside it, and certainly not the machine next to it.
   */
  it("falls back field by field when a stored entry is half nonsense", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      machineSessionViews: {
        "m-1": { sort: "by-vibes", window: "1m" },
        "m-2": "not an object",
        "m-3": { sort: "created", window: "all" },
      },
    }));

    render(
      <AppProvider value={{ store: createSessionStore(), controller: noop() }}>
        <Answer machineId="m-1" />
        <Answer machineId="m-2" />
        <Answer machineId="m-3" />
      </AppProvider>,
    );

    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/1m");
    expect(screen.getByTestId("view-m-2").textContent).toBe("activity/all");
    expect(screen.getByTestId("view-m-3").textContent).toBe("created/all");
  });

  it("answers per machine rather than globally", async () => {
    const user = userEvent.setup();
    render(
      <AppProvider value={{ store: createSessionStore(), controller: noop() }}>
        <Answer machineId="m-1" />
        <Answer machineId="m-2" />
      </AppProvider>,
    );

    await user.click(screen.getByTestId("month-m-1"));

    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/1m");
    expect(screen.getByTestId("view-m-2").textContent).toBe("activity/all");
  });

  /**
   * The setter replaces the whole record, so selecting the record - or building the view object
   * inside the selector - would re-render every machine on screen whenever any one of them changed,
   * and each machine row carries its sessions.
   */
  it("does not re-render a machine when an unrelated machine's horizon changes", async () => {
    const user = userEvent.setup();
    let renders = 0;

    function Counted() {
      renders += 1;
      useMachineSessionView("m-2");
      return <span data-testid="counted" />;
    }

    render(
      <AppProvider value={{ store: createSessionStore(), controller: noop() }}>
        <Answer machineId="m-1" />
        <Counted />
      </AppProvider>,
    );
    const before = renders;

    await user.click(screen.getByTestId("month-m-1"));

    // Guard first: without this the case passes vacuously against a setter that does nothing.
    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/1m");
    expect(renders).toBe(before);
  });

  /** Settings persist to the one origin every scenario shares, so the gallery needs a way back. */
  it("forgets every machine's choice when the scenario harness clears them", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(<Probe store={store} machineId="m-1" />);

    await user.click(screen.getByTestId("month-m-1"));
    act(() => store.getState().clearMachineSessionViews());

    expect(screen.getByTestId("view-m-1").textContent).toBe("activity/all");
    expect(persisted().machineSessionViews).toEqual({});
  });
});

/**
 * Where the sort and the horizon are reached from, now that the machine row has no second line.
 *
 * They moved into that machine's `...` (design 2026-08-28), so the cases that used to assert "the
 * line is there / the line is gone with the fold" are now about the menu. The fold case is the one
 * that changed meaning rather than location: the controls used to *disappear* when a machine folded,
 * because they were on a line that only existed while expanded. They no longer do, and that is
 * deliberate -- ordering a folded machine's list is a reasonable thing to set before unfolding it,
 * and the menu is the same one control either way.
 *
 * The permission glyph is asserted here too, for the reason it always was: it moved, and a row that
 * silently stopped reporting access would be a real loss rather than a tidier line.
 */
describe("MachineSection's view controls", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  const MENU = "more actions for box-m-1";
  const SORT = "sort box-m-1's sessions";
  const HORIZON = "how far back box-m-1's sessions go";
  /** `MachinePermissionIcon`'s own label for `write`, which is both its `title` and its `aria-label`. */
  const GLYPH = "You can run and type here";

  function renderSection(store: StoreApi<SessionState>, sessionCount = 3) {
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <MachineSection host={host("m-1", sessionCount)}>
          <li data-testid="row">a session row</li>
        </MachineSection>
      </AppProvider>,
    );
  }

  /** The header row, reached through the one control on it that carries the machine's name. */
  function row(): HTMLElement {
    const header = screen.getByLabelText("new chat on box-m-1").closest("h3");
    if (header === null) throw new Error("the `+` is not on a header row");
    return header;
  }

  /**
   * Open the machine's menu, which is the row's **context menu**: no `...` to click.
   *
   * `fireEvent` rather than `userEvent`, which has no right-click of its own that jsdom honours here.
   * The event is what matters: it is the same one the <kbd>Menu</kbd> key produces.
   */
  function openMenu(): void {
    fireEvent.contextMenu(row(), { clientX: 40, clientY: 60 });
  }

  it("offers a sort and a horizon inside the row's menu", async () => {
    userEvent.setup();
    renderSection(createSessionStore());
    // Not on the row itself: that is the whole change, and asserting it here is what stops the
    // controls creeping back onto a line this suite would otherwise still pass with.
    expect(screen.queryByLabelText(SORT)).toBeNull();

    openMenu();

    expect(await screen.findByRole("menu", { name: MENU })).toBeTruthy();
    expect(await screen.findByLabelText(SORT)).toBeTruthy();
    expect(screen.getByLabelText(HORIZON)).toBeTruthy();
    // Both current answers are readable straight away, which is what the labels on the old second
    // line did and what a submenu would have cost.
    expect(screen.getByRole("menuitemradio", { name: "Last response" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "All time" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the permission glyph on the row when the machine folds", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    act(() => store.getState().setMachineAccess([{ machineId: "m-1", permission: "write" }]));
    renderSection(store);
    // Guard: on screen to begin with, so its presence below is not a test that never had it.
    expect(screen.queryByLabelText(GLYPH)).not.toBeNull();

    await user.click(screen.getByRole("button", { name: /collapse box-m-1/i }));

    /*
      Still there. It used to vanish with the fold, because it lived on a line that only existed
      while expanded -- and "this machine is read-only" is a fact about the machine rather than about
      its visible rows, so a folded row hiding it was the second line's accident rather than an
      intent worth preserving.
    */
    expect(screen.queryByLabelText(GLYPH)).not.toBeNull();
    // ...and the menu is still reachable, which is the other half of "the fold takes nothing away":
    // it is the row's own context menu, and a folded row is still the row.
    openMenu();
    expect(await screen.findByRole("menu", { name: MENU })).toBeTruthy();
  });

  /** Two groups over an empty list say nothing the machine's own row does not already say. */
  it("offers no ordering on a machine with no sessions", async () => {
    renderSection(createSessionStore(), 0);

    openMenu();

    await screen.findByRole("menu", { name: MENU });
    expect(screen.queryByLabelText(SORT)).toBeNull();
    expect(screen.queryByLabelText(HORIZON)).toBeNull();
  });
});
