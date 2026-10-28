import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionResource } from "./panes.js";
import {
  installSessionTitleMenu,
  publishSessionMenu,
  sessionMenuCommand,
  sessionMenuKey,
  useTitleBarMenu,
  type SessionMenuRuns,
  type SessionTitleMenuDeps,
} from "./sessionTitleMenu.js";

/**
 * The hoisted header's "…" items, carried by the editor group's own menu in buddy mode.
 *
 * The workbench is faked at the seams `installSessionTitleMenu` takes: what is pinned is which
 * resources each item's context key holds (the `when` reads that), that the command runs the
 * offering header's item for the resource the menu hands it, and that the header is told to drop its
 * own "…" only while the group menu is there.
 */

function fakeWorkbench() {
  const keys = new Map<string, unknown>();
  const commands = new Map<string, (accessor: unknown, ...args: unknown[]) => void>();
  const menuItems: Array<{ group: string; order: number; command: { id: string; title: string } }> = [];
  const deps = {
    MenuRegistry: {
      appendMenuItem: (_menu: unknown, item: (typeof menuItems)[number]) => {
        menuItems.push(item);
        return { dispose: () => menuItems.splice(menuItems.indexOf(item), 1) };
      },
    },
    EditorTitle: "EditorTitle",
    CommandsRegistry: {
      registerCommand: (id: string, handler: (accessor: unknown, ...args: unknown[]) => void) => {
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
      },
    },
    ContextKeyExpr: { and: (...clauses: unknown[]) => clauses, equals: () => ({}), in: () => ({}) },
    contextKeys: {
      createKey: (key: string, value: unknown) => {
        keys.set(key, value);
        return { set: (next: unknown) => keys.set(key, next), reset: () => keys.delete(key) };
      },
    },
    sessionEditorTypeId: "cadre.sessionEditor",
    titles: { merge: "Merge", discard: "Discard", "open-review": "Open Review", branch: "Branch from here", close: "Close chat" },
  } as unknown as SessionTitleMenuDeps;
  return { deps, keys, commands, menuItems };
}

const resource = (sessionId: string) => sessionResource({ sessionId });

let installed: { dispose(): void } | undefined;
afterEach(() => {
  cleanup();
  installed?.dispose();
  installed = undefined;
});

describe("the group menu's session items", () => {
  it("contributes every item, in the header's order, above VS Code's own groups", () => {
    const wb = fakeWorkbench();
    installed = installSessionTitleMenu(wb.deps);
    expect(wb.menuItems.map((item) => item.command.title))
      .toEqual(["Merge", "Discard", "Open Review", "Branch from here", "Close chat"]);
    // `1_` is the first group VS Code puts in this menu.
    for (const item of wb.menuItems) expect(item.group < "1_").toBe(true);
  });

  it("keys each item to the resources whose header offers it, per session", () => {
    const wb = fakeWorkbench();
    installed = installSessionTitleMenu(wb.deps);
    const offA = publishSessionMenu("s-a", { branch: vi.fn(), close: vi.fn() });
    const offB = publishSessionMenu("s-b", { merge: vi.fn() });
    expect(wb.keys.get(sessionMenuKey("close"))).toEqual({ [resource("s-a").toString()]: true });
    expect(wb.keys.get(sessionMenuKey("merge"))).toEqual({ [resource("s-b").toString()]: true });
    offA();
    expect(wb.keys.get(sessionMenuKey("close"))).toEqual({});
    offB();
    expect(wb.keys.get(sessionMenuKey("merge"))).toEqual({});
  });

  it("runs the item of the session the menu names, not another's", () => {
    const wb = fakeWorkbench();
    installed = installSessionTitleMenu(wb.deps);
    const closeA = vi.fn();
    const closeB = vi.fn();
    const offA = publishSessionMenu("s-a", { close: closeA });
    const offB = publishSessionMenu("s-b", { close: closeB });
    wb.commands.get(sessionMenuCommand("close"))!(undefined, resource("s-b"));
    expect(closeB).toHaveBeenCalledOnce();
    expect(closeA).not.toHaveBeenCalled();
    // A resource that is not a session, or no argument at all, runs nothing.
    wb.commands.get(sessionMenuCommand("close"))!(undefined, undefined);
    expect(closeA).not.toHaveBeenCalled();
    offA();
    offB();
  });

  it("withdraws everything when uninstalled", () => {
    const wb = fakeWorkbench();
    installed = installSessionTitleMenu(wb.deps);
    installed.dispose();
    installed = undefined;
    expect(wb.menuItems).toEqual([]);
    expect(wb.commands.size).toBe(0);
    expect(wb.keys.size).toBe(0);
  });
});

describe("installing twice", () => {
  it("registers once, and stays until the last installation is released", () => {
    const wb = fakeWorkbench();
    const first = installSessionTitleMenu(wb.deps);
    const second = installSessionTitleMenu(wb.deps);
    expect(wb.menuItems).toHaveLength(5);
    const off = publishSessionMenu("s-a", { close: vi.fn() });
    first.dispose();
    first.dispose();
    expect(wb.menuItems).toHaveLength(5);
    expect(wb.keys.get(sessionMenuKey("close"))).toEqual({ [resource("s-a").toString()]: true });
    second.dispose();
    expect(wb.menuItems).toHaveLength(0);
    off();
  });
});

describe("useTitleBarMenu", () => {
  function Header({ runs, onResult }: { runs: SessionMenuRuns | undefined; onResult: (inMenu: boolean) => void }) {
    onResult(useTitleBarMenu("s-1", runs));
    return null;
  }

  it("tells a hoisted header to drop its own menu only while the group menu is there", () => {
    const seen: boolean[] = [];
    const record = (inMenu: boolean) => { seen.push(inMenu); };
    render(<Header runs={{ close: vi.fn() }} onResult={record} />);
    expect(seen.at(-1)).toBe(false);

    const wb = fakeWorkbench();
    act(() => { installed = installSessionTitleMenu(wb.deps); });
    expect(seen.at(-1)).toBe(true);
    expect(wb.keys.get(sessionMenuKey("close"))).toEqual({ [resource("s-1").toString()]: true });

    act(() => { installed!.dispose(); installed = undefined; });
    expect(seen.at(-1)).toBe(false);
  });

  it("publishes nothing for a header that is not hoisted", () => {
    const wb = fakeWorkbench();
    installed = installSessionTitleMenu(wb.deps);
    const seen: boolean[] = [];
    render(<Header runs={undefined} onResult={(inMenu) => { seen.push(inMenu); }} />);
    expect(seen.at(-1)).toBe(false);
    expect(wb.keys.get(sessionMenuKey("close"))).toEqual({});
  });

  it("runs the header's latest closure, without re-publishing on every render", () => {
    const wb = fakeWorkbench();
    installed = installSessionTitleMenu(wb.deps);
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<Header runs={{ close: first }} onResult={() => {}} />);
    const keyBefore = wb.keys.get(sessionMenuKey("close"));
    rerender(<Header runs={{ close: second }} onResult={() => {}} />);
    expect(wb.keys.get(sessionMenuKey("close"))).toBe(keyBefore);
    wb.commands.get(sessionMenuCommand("close"))!(undefined, resource("s-1"));
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });
});
