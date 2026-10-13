import { act, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { createPathTree, type PathNode, type PathTreeHandle, type PathTreeOptions } from "./pathTree.js";

const handles: PathTreeHandle[] = [];
const hosts: HTMLElement[] = [];
afterEach(async () => {
  await act(async () => { for (const handle of handles.splice(0)) handle.dispose(); });
  for (const host of hosts.splice(0)) host.remove();
});

async function mount(roots: PathNode[], options: Partial<PathTreeOptions> = {}) {
  const host = document.createElement("div");
  hosts.push(host);
  document.body.append(host);
  const source = { roots: async () => roots, children: async () => ({ entries: [] as PathNode[] }) };
  const config: PathTreeOptions = {
    source, select: "both", separator: "/", ariaLabel: "Files",
    onSelect: vi.fn(), onConfirm: vi.fn(), onError: vi.fn(), onTruncated: vi.fn(), ...options,
  };
  let handle!: PathTreeHandle;
  await act(async () => { handle = await createPathTree(host, config); });
  handles.push(handle);
  return { handle, view: within(host), config };
}

it("uses compact accessible REUI rows and confirms files with Enter", async () => {
  const file = { path: "/notes.txt", name: "notes.txt", isDir: false };
  const { handle, view, config } = await mount([file]);
  await act(async () => {
    expect(await handle.reveal(file.path)).toBe(true);
    handle.focus();
    expect(document.activeElement).toBe(view.getByRole("treeitem", { name: "notes.txt" }));
  });
  const row = view.getByRole("treeitem", { name: "notes.txt" });
  expect(row.getAttribute("data-slot")).toBe("tree-item");
  expect(row.getAttribute("aria-expanded")).toBeNull();
  expect(row.getAttribute("aria-selected")).toBe("true");
  expect(row.querySelectorAll("svg")).toHaveLength(1);
  await waitFor(() => expect(document.activeElement).toBe(row));
  await userEvent.keyboard("{Enter}");
  expect(config.onConfirm).toHaveBeenCalledOnce();
  expect(config.onConfirm).toHaveBeenCalledWith(file);
});

it("selects folders without expanding on a label click; the chevron expands", async () => {
  const folder = { path: "/repo", name: "repo", isDir: true };
  const { view, config } = await mount([folder]);
  const row = view.getByRole("treeitem", { name: "repo" });
  await userEvent.click(row);
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(config.onSelect).toHaveBeenCalledWith(folder);
  await userEvent.click(row.querySelector<HTMLElement>("[data-tree-toggle]")!);
  expect(row.getAttribute("aria-expanded")).toBe("true");
});

it("compares Windows paths without changing their spelling", async () => {
  const folder = { path: "C:\\Work", name: "Work", isDir: true };
  const { handle, config } = await mount([folder], { separator: "\\" });
  await act(async () => { expect(await handle.reveal("c:/work/")).toBe(true); });
  expect(config.onSelect).toHaveBeenCalledWith(folder);
});

it("does not select a differently cased POSIX path", async () => {
  const { handle, config } = await mount([{ path: "/Repo", name: "Repo", isDir: true }]);
  await act(async () => { expect(await handle.reveal("/repo")).toBe(false); });
  expect(config.onSelect).not.toHaveBeenCalled();
});

it("does not treat a POSIX backslash as a directory separator", async () => {
  const file = { path: "/a/b", name: "b", isDir: false };
  const { handle, config } = await mount([file]);
  await act(async () => { expect(await handle.reveal("/a\\b")).toBe(false); });
  expect(config.onSelect).not.toHaveBeenCalled();
});

it("clears the previous file when navigation focuses a directory", async () => {
  const file = { path: "/notes.txt", name: "notes.txt", isDir: false };
  const folder = { path: "/repo", name: "repo", isDir: true };
  const { handle, view, config } = await mount([file, folder], { select: "file" });
  await act(async () => { expect(await handle.reveal(file.path)).toBe(true); });
  await act(async () => { expect(await handle.reveal(folder.path)).toBe(true); });
  expect(config.onSelect).toHaveBeenLastCalledWith(undefined);
  expect(view.getByRole("treeitem", { name: "notes.txt" }).getAttribute("aria-selected")).toBe("false");
});

it("retries a failed folder listing when it is expanded again", async () => {
  const folder = { path: "/repo", name: "repo", isDir: true };
  const file = { path: "/repo/notes.txt", name: "notes.txt", isDir: false };
  const children = vi.fn().mockRejectedValueOnce(new Error("Temporarily offline"))
    .mockResolvedValue({ entries: [file] });
  const { view, config } = await mount([folder], { source: { roots: async () => [folder], children } });
  const toggle = view.getByRole("treeitem", { name: "repo" }).querySelector<HTMLElement>("[data-tree-toggle]")!;
  await userEvent.click(toggle);
  await waitFor(() => expect(config.onError).toHaveBeenCalledWith(folder.path, "Temporarily offline"));
  await userEvent.click(toggle);
  await userEvent.click(toggle);
  await waitFor(() => expect(view.getByRole("treeitem", { name: "notes.txt" })).toBeTruthy());
  expect(children).toHaveBeenCalledTimes(2);
});

it("aborts a pending branch listing and ignores its late result after disposal", async () => {
  const folder = { path: "/repo", name: "repo", isDir: true };
  let signal!: AbortSignal;
  let finish!: (value: { entries: PathNode[] }) => void;
  const children = vi.fn((_path: string, requested: AbortSignal) => {
    signal = requested;
    return new Promise<{ entries: PathNode[] }>((resolve) => { finish = resolve; });
  });
  const { handle, config } = await mount([folder], { source: { roots: async () => [folder], children } });
  let pending!: Promise<boolean>;
  await act(async () => { pending = handle.reveal("/repo"); });
  await waitFor(() => expect(children).toHaveBeenCalled());
  await act(async () => { handle.dispose(); finish({ entries: [] }); expect(await pending).toBe(false); });
  handles.splice(handles.indexOf(handle), 1);
  expect(signal.aborted).toBe(true);
  expect(config.onSelect).not.toHaveBeenCalled();
  expect(config.onError).not.toHaveBeenCalled();
});

it("keeps an empty roots listing usable without trying to focus a nonexistent row", async () => {
  const { handle, view } = await mount([]);
  await act(async () => { handle.focus(); expect(await handle.reveal("/missing")).toBe(false); });
  expect(view.getByRole("tree")).toBeTruthy();
  expect(view.queryByRole("treeitem")).toBeNull();
});
