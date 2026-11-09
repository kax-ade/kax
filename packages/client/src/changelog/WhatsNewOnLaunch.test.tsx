import { StrictMode } from "react";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import { platform as webPlatform } from "../platform/index.js";
import type { Platform } from "../platform/types.js";
import { createSessionStore, settingsFromDocument } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { WhatsNewOnLaunch } from "./WhatsNewOnLaunch.js";

const e = (version: string): ChangelogEntry => ({ version, date: "2026-10-15", markdown: `notes for ${version}` });
const ENTRIES = [e("0.2.23"), e("0.2.22")];

function mount(doc: string | undefined, kind: Platform["kind"] = "tauri", strict = false, held = false) {
  const store = createSessionStore({ settings: settingsFromDocument(doc) });
  const platform: Platform = { ...webPlatform, kind, getAppVersion: async () => "0.2.23" };
  const tree = (h: boolean) => (
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller: {} as Controller }}>
        <WhatsNewOnLaunch load={async () => ENTRIES} held={h} />
      </AppProvider>
    </PlatformProvider>
  );
  const wrap = (h: boolean) => (strict ? <StrictMode>{tree(h)}</StrictMode> : tree(h));
  const { rerender } = render(wrap(held));
  return Object.assign(store, { release: () => rerender(wrap(false)), hold: () => rerender(wrap(true)) });
}

describe("WhatsNewOnLaunch", () => {
  it("opens on an update and records the version when closed", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }));
    expect(await screen.findByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(store.getState().lastSeenVersion).toBe("0.2.23");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("records a fresh install without opening", async () => {
    const store = mount(undefined);
    await waitFor(() => expect(store.getState().lastSeenVersion).toBe("0.2.23"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("never opens in the browser build", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }), "web");
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
  });

  it("under StrictMode opens exactly one dialog and records once closed", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }), "tauri", true);
    expect(await screen.findByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(store.getState().lastSeenVersion).toBe("0.2.23");
  });

  it("while held (quick setup pending or active) neither opens nor records, then opens on release", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }), "tauri", false, true);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
    store.release();
    expect(await screen.findByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
  });

  it("once closed, a hold taken and released later in the launch does not reopen it", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }));
    expect(await screen.findByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    store.hold();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(store.getState().lastSeenVersion).toBe("0.2.23");
    store.release();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("while held a fresh install is not recorded either", async () => {
    const store = mount(undefined, "tauri", false, true);
    await new Promise((r) => setTimeout(r, 30));
    expect(store.getState().lastSeenVersion).toBeUndefined();
    store.release();
    await waitFor(() => expect(store.getState().lastSeenVersion).toBe("0.2.23"));
  });

  it("Escape closes it and records the version exactly once", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }), "tauri", true);
    const heading = await screen.findByRole("heading", { name: "What's new in 0.2.23" });
    let writes = 0;
    store.subscribe((s, prev) => { if (s.lastSeenVersion !== prev.lastSeenVersion) writes++; });
    fireEvent.keyDown(heading, { key: "Escape" });
    await waitFor(() => expect(store.getState().lastSeenVersion).toBe("0.2.23"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toBe(1);
  });

  it("under StrictMode a fresh install is recorded without opening", async () => {
    const store = mount(undefined, "tauri", true);
    await waitFor(() => expect(store.getState().lastSeenVersion).toBe("0.2.23"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
