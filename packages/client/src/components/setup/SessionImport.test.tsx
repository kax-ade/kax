import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionImport } from "./SessionImport.js";
import type { LocalImport } from "../workspacePages/StartActions.js";
import type { Verdict } from "../folderVetting.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const folders = [
  { machineId: "local", path: "/work/api", name: "api", sessionCount: 2, lastActiveAt: "2026-10-09" },
  { machineId: "local", path: "/work/notes", name: "notes", sessionCount: 1, lastActiveAt: "2026-10-09" },
];
// One store for the file: `rerender` must hand the same provider value back, or React remounts.
const store = createSessionStore();
function withStore(node: React.ReactNode) {
  return <AppProvider value={{ store, controller: {} as unknown as Controller }}>{node}</AppProvider>;
}

// The checkbox list is the switch's *off* face; the auto-register cases below turn it back on.
beforeEach(() => store.getState().setAutoRegisterFolders(false));

function importer(overrides: Partial<LocalImport> = {}): LocalImport {
  return { folders, busy: false, result: undefined, verdict: (folder) => ({ path: folder.path }), run: vi.fn(async () => {}), ...overrides };
}

it("imports only selected folders and supports deselecting all", () => {
  const source = importer();
  render(withStore(<SessionImport importer={source} />));
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  fireEvent.click(screen.getByRole("button", { name: "Import selected folders (1)" }));
  expect(source.run).toHaveBeenCalledWith([folders[1]]);
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
  expect(screen.getByRole("button", { name: "Import selected folders (0)" }).hasAttribute("disabled")).toBe(true);
});

it("retains selection when successful folders disappear and allows retrying failures", () => {
  const source = importer();
  const view = render(withStore(<SessionImport importer={source} />));
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  view.rerender(withStore(<SessionImport importer={{ ...source, folders: [folders[0]], result: { added: [{ path: "/work/notes", projectId: "notes" }], already: [], failed: [{ path: "/work/api", message: "Permission denied" }] } }} />));
  expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain("Permission denied");
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  fireEvent.click(screen.getByRole("button", { name: "Import selected folders (1)" }));
  expect(source.run).toHaveBeenCalledWith([folders[0]]);
});

it("disables selection and repeat import during a running operation", () => {
  render(withStore(<SessionImport importer={importer({ busy: true })} />));
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  for (const checkbox of screen.getAllByRole("checkbox")) expect(checkbox.hasAttribute("disabled")).toBe(true);
});

it("shows an empty state without a folder creation form", () => {
  render(withStore(<SessionImport importer={importer({ folders: [] })} />));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("is on out of the box: the folders are listed as what will be registered, with nothing to tick", () => {
  localStorage.clear();
  expect(createSessionStore().getState().autoRegisterFolders).toBe(true);
  store.getState().setAutoRegisterFolders(true);
  render(withStore(<SessionImport importer={importer()} />));
  expect(screen.getByRole("switch", { name: "Auto register" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByTestId("setup-auto-register-list").textContent).toContain("/work/api");
  expect(screen.queryAllByRole("checkbox")).toEqual([]);
  expect(screen.queryByRole("button", { name: /Import selected/ })).toBeNull();
});

it("turned off, it brings back the manual import and is saved on the store", () => {
  store.getState().setAutoRegisterFolders(true);
  render(withStore(<SessionImport importer={importer()} />));
  fireEvent.click(screen.getByRole("switch", { name: "Auto register" }));
  expect(store.getState().autoRegisterFolders).toBe(false);
  expect(screen.getByText(/Detected folders stay out of the workspace/)).toBeTruthy();
  expect(screen.getAllByRole("checkbox").length).toBe(3);
  expect(screen.getByRole("button", { name: "Import selected folders (2)" })).toBeTruthy();
});

/**
 * The switch changes what is drawn, never what is ticked: turned on and back off, the ticks are the
 * ones the reader left -- not every folder again.
 */
it.each([
  { where: "the setup", standalone: false },
  { where: "the Import projects page", standalone: true },
])("keeps the ticks across Auto register on and off, in $where", ({ standalone }) => {
  render(withStore(<SessionImport importer={importer()} standalone={standalone} />));
  const api = () => screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement;
  const notes = () => screen.getByRole("checkbox", { name: "/work/notes" }) as HTMLInputElement;
  // Leave exactly one ticked, whichever way the page started.
  if (api().checked) fireEvent.click(api());
  if (!notes().checked) fireEvent.click(notes());
  const toggle = screen.getByRole("switch", { name: "Auto register" });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(api().checked).toBe(false);
  expect(notes().checked).toBe(true);
});

/** The page is where folders are chosen, so nothing starts ticked -- nor does a folder detected later. */
it("ticks nothing on the Import projects page, including a folder detected afterwards", () => {
  const source = importer({ folders: [folders[0]!] });
  const view = render(withStore(<SessionImport importer={source} standalone />));
  expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(false);
  view.rerender(withStore(<SessionImport importer={{ ...source, folders }} standalone />));
  expect((screen.getByRole("checkbox", { name: "/work/notes" }) as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole("button", { name: "Import selected folders (0)" }).hasAttribute("disabled")).toBe(true);
});

/** On the page the button is always there: with nothing ticked, and with Auto register on. */
it("always draws the page's import button, disabled while Auto register is on", () => {
  store.getState().setAutoRegisterFolders(true);
  render(withStore(<SessionImport importer={importer()} standalone />));
  expect(screen.getByTestId("import-projects-actions")).toBeDefined();
  expect(screen.getByRole("button", { name: /^Import selected folders/ }).hasAttribute("disabled")).toBe(true);
});

/** A tick belongs to the folder: the same folder spelled differently on the next refresh keeps it. */
it("keeps a tick when discovery spells the folder differently", () => {
  const spelled = [{ ...folders[0]!, path: "C:\\Work\\Api" }];
  const source = importer({ folders: spelled });
  const view = render(withStore(<SessionImport importer={source} standalone />));
  fireEvent.click(screen.getByRole("checkbox", { name: "C:\\Work\\Api" }));
  view.rerender(withStore(<SessionImport importer={{ ...source, folders: [{ ...folders[0]!, path: "c:/work/api" }] }} standalone />));
  expect((screen.getByRole("checkbox", { name: "c:/work/api" }) as HTMLInputElement).checked).toBe(true);
});

/** #1382: the machine's verdicts decide what is offered, and what starts ticked. */
describe("with the machine's verdicts", () => {
  const home = { machineId: "local", path: "/Users/me", name: "me", sessionCount: 9, lastActiveAt: "2026-10-09" };
  const temp = { machineId: "local", path: "/tmp/scratch", name: "scratch", sessionCount: 1, lastActiveAt: "2026-10-09" };
  const verdicts: Record<string, Verdict> = {
    "/work/api": { path: "/work/api" },
    "/work/notes": { path: "/work/notes" },
    "/Users/me": { path: "/Users/me", refusal: "home" },
    "/tmp/scratch": { path: "/tmp/scratch", caution: "temp" },
  };
  const vetted = (overrides: Partial<LocalImport> = {}) =>
    importer({ folders: [...folders, home, temp], verdict: (folder) => verdicts[folder.path], ...overrides });

  it("leaves a refused folder out of the list and says why", () => {
    render(withStore(<SessionImport importer={vetted()} />));
    expect(screen.queryByRole("checkbox", { name: "/Users/me" })).toBeNull();
    const refused = screen.getByTestId("setup-import-refused");
    expect(refused.textContent).toContain("/Users/me");
    expect(refused.textContent).toContain("Your home directory can't be a project");
  });

  it("ticks the ordinary folders and leaves a cautioned one unticked, labelled", () => {
    const source = vetted();
    render(withStore(<SessionImport importer={source} />));
    expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "/tmp/scratch" }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId("setup-import-caution").textContent).toBe("Temporary folder");
    fireEvent.click(screen.getByRole("button", { name: "Import selected folders (2)" }));
    expect(source.run).toHaveBeenCalledWith(folders);
  });

  it("can still tick a cautioned folder by hand, and Select all means all", () => {
    const source = vetted();
    render(withStore(<SessionImport importer={source} />));
    fireEvent.click(screen.getByRole("checkbox", { name: "/tmp/scratch" }));
    expect((screen.getByRole("checkbox", { name: "/tmp/scratch" }) as HTMLInputElement).checked).toBe(true);
    // Everything is ticked now, so the first press clears, and the second ticks every folder.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
    expect(screen.getByRole("button", { name: "Import selected folders (0)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
    fireEvent.click(screen.getByRole("button", { name: "Import selected folders (3)" }));
    expect(source.run).toHaveBeenCalledWith([...folders, temp]);
  });

  it("ticks nothing it has not heard about yet, and says it is checking", () => {
    render(withStore(<SessionImport importer={vetted({ verdict: () => undefined })} />));
    expect(screen.getByTestId("setup-import-vetting")).toBeTruthy();
    for (const path of ["/work/api", "/tmp/scratch"]) {
      expect((screen.getByRole("checkbox", { name: path }) as HTMLInputElement).checked).toBe(false);
    }
  });

  it("with Auto register on, lists a cautioned folder as one it will skip, and a refused one not at all", () => {
    store.getState().setAutoRegisterFolders(true);
    render(withStore(<SessionImport importer={vetted()} />));
    const list = screen.getByTestId("setup-auto-register-list").textContent ?? "";
    expect(list).not.toContain("/Users/me");
    expect(screen.getByTestId("setup-import-caution").textContent).toBe("Temporary folder · not registered automatically");
  });
  /** A tick made while the machine was still being asked survives its answer. */
  it("keeps a tick made before the verdict arrived", () => {
    const pending = vetted({ verdict: () => undefined });
    const view = render(withStore(<SessionImport importer={pending} />));
    fireEvent.click(screen.getByRole("checkbox", { name: "/work/notes" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
    view.rerender(withStore(<SessionImport importer={{ ...pending, verdict: (folder) => verdicts[folder.path] }} />));
    expect((screen.getByRole("checkbox", { name: "/work/notes" }) as HTMLInputElement).checked).toBe(true);
    // Unticked by hand stays unticked, though the machine now suggests it.
    expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(false);
  });
  /** No answer came (a deadline, a refusal): that might be the home directory, so nothing is pre-ticked. */
  it("ticks nothing the machine did not answer about", () => {
    render(withStore(<SessionImport importer={vetted({ verdict: () => null })} />));
    for (const path of ["/work/api", "/Users/me"]) {
      expect((screen.getByRole("checkbox", { name: path }) as HTMLInputElement).checked).toBe(false);
    }
  });
});
