import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { platform } from "../../platform/index.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";
import { AboutSettings } from "./AboutSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AboutSettings", () => {
  it("renders the app name and a version a bug report can quote", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings />
      </AppProvider>,
    );
    expect(screen.getByText("CADRE")).toBeDefined();
    // There is no Tauri runtime under jsdom, which is the *interesting* case: this panel is the one
    // place a preview tester can read the build number without a terminal, and it used to answer
    // "dev" wherever the IPC was absent. `findByText` because the version arrives from an effect.
    expect(await screen.findByText(BUILD_VERSION)).toBeDefined();
    expect(BUILD_VERSION).not.toBe("dev");
  });

  it("carries the non-affiliation disclaimer (DESIGN.md Appendix B, #753)", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings />
      </AppProvider>,
    );
    expect(screen.getByTestId("about-trademark").textContent).toBe(
      "Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.",
    );
  });

  it("links the hosted relay's terms and privacy notice, and only when the build has one", () => {
    const store = createSessionStore();
    const { unmount } = render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings officialRelayUrl="https://cadre.example.com" />
      </AppProvider>,
    );
    // Named as the hosted relay's: this box is read by people on every relay.
    expect(screen.getByTestId("legal-hosted").textContent).toMatch(/^Hosted relay \(cadre\.example\.com\):/);
    expect(screen.getByRole("link", { name: "Beta terms" }).getAttribute("href")).toBe("https://cadre.example.com/terms");
    expect(screen.getByRole("link", { name: "Privacy notice" }).getAttribute("href")).toBe("https://cadre.example.com/privacy");
    unmount();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings officialRelayUrl="" />
      </AppProvider>,
    );
    expect(screen.queryByRole("link", { name: "Beta terms" })).toBeNull();
  });

  it("links the alpha's known issues in the browser, and only when the build has an official relay (#756)", () => {
    const store = createSessionStore();
    const openExternal: Platform["openExternal"] = vi.fn(async () => {});
    const { unmount } = render(
      <PlatformProvider value={{ ...platform, openExternal }}>
        <AppProvider value={{ store, controller: noop() }}>
          <AboutSettings officialRelayUrl="https://cadre.example.com" />
        </AppProvider>
      </PlatformProvider>,
    );
    const link = screen.getByRole("link", { name: "Known issues in this alpha" });
    expect(link.getAttribute("href")).toBe("https://cadre.example.com/known-issues");
    fireEvent.click(link);
    expect(openExternal).toHaveBeenCalledWith("https://cadre.example.com/known-issues");
    unmount();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings officialRelayUrl="" />
      </AppProvider>,
    );
    expect(screen.queryByRole("link", { name: "Known issues in this alpha" })).toBeNull();
  });

  it("prints the known-issues URL when the browser cannot be opened", async () => {
    const store = createSessionStore();
    render(
      <PlatformProvider value={{ ...platform, openExternal: async () => { throw new Error("no browser"); } }}>
        <AppProvider value={{ store, controller: noop() }}>
          <AboutSettings officialRelayUrl="https://cadre.example.com" />
        </AppProvider>
      </PlatformProvider>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Known issues in this alpha" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not open your browser. The page is at https://cadre.example.com/known-issues",
    );
  });

  it("shows the bundled THIRD_PARTY_NOTICES on request", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings />
      </AppProvider>,
    );
    expect(screen.queryByLabelText("third-party notices")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show third-party notices" }));
    // The real file, through the real loader: a loader that resolved to nothing would fail here.
    const notices = await screen.findByLabelText("third-party notices");
    expect(notices.textContent).toMatch(/^# Third-party notices/);
    expect(notices.textContent).toContain("MPL-2.0");
    fireEvent.click(screen.getByRole("button", { name: "Hide third-party notices" }));
    expect(screen.queryByLabelText("third-party notices")).toBeNull();
  });

  it("says so when the notices cannot be loaded", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings loadNotices={() => Promise.reject(new Error("chunk failed"))} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show third-party notices" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The third-party notices could not be loaded.");
  });
});

describe("AboutSettings diagnostics (#750)", () => {
  it("assembles the bundle from the running engine, fetches the daemon log, and masks its secrets", async () => {
    const { LocalDaemonContext } = await import("../../daemon/context.js");
    const { INERT_LOCAL_DAEMON } = await import("../../daemon/useLocalDaemon.js");
    const { fireEvent } = await import("@testing-library/react");
    const { vi } = await import("vitest");
    const token = "fixture_token_0123456789abcdefABCDEF0123456789";
    const loadLogs = vi.fn();
    const store = createSessionStore();
    const daemon = {
      ...INERT_LOCAL_DAEMON,
      available: true,
      loadLogs,
      logLines: [`2026-09-24T10:00:00Z INFO accepted token=${token} from /srv/people/alice/.cadre/daemon.lock`],
      status: {
        state: "running",
        url: "ws://127.0.0.1:7878",
        info: {
          // Outside the generic /Users and /home patterns, so only the home derived from the state
          // directory can mask it: this is what pins that the derivation is wired in.
          pid: 1, port: 7878, stateDir: "/srv/people/alice/.cadre", logFile: "/srv/people/alice/.cadre/logs/daemon.log",
          startedBy: "app", nonce: "n", cadreVersion: "9.9.9", protocolVersion: "0.1.0",
          build: { commit: "feedbee", committedAt: "2026-09-24T09:00:00Z" },
        },
      },
    } as unknown as import("../../daemon/useLocalDaemon.js").LocalDaemonControls;
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <LocalDaemonContext.Provider value={daemon}>
          <AboutSettings />
        </LocalDaemonContext.Provider>
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(loadLogs).toHaveBeenCalledTimes(1);
    const text = screen.getByLabelText<HTMLTextAreaElement>("diagnostics bundle").value;
    expect(text).toContain("engine: cadred 9.9.9 (protocol 0.1.0)");
    expect(text).toContain("engine build: feedbee");
    expect(text).toContain("~/.cadre/daemon.lock");
    expect(text).not.toContain(token);
    expect(text).not.toContain("alice");
  });
});

describe("AboutSettings diagnostics when the log cannot be read (#750)", () => {
  it("says why instead of leaving \"loading...\" to be copied", async () => {
    const { LocalDaemonContext } = await import("../../daemon/context.js");
    const { INERT_LOCAL_DAEMON } = await import("../../daemon/useLocalDaemon.js");
    const { fireEvent } = await import("@testing-library/react");
    const daemon = {
      ...INERT_LOCAL_DAEMON,
      available: true,
      loadLogs: () => {},
      actionError: "cadre daemon logs exited with 1",
    } as unknown as import("../../daemon/useLocalDaemon.js").LocalDaemonControls;
    render(
      <AppProvider value={{ store: createSessionStore(), controller: noop() }}>
        <LocalDaemonContext.Provider value={daemon}><AboutSettings /></LocalDaemonContext.Provider>
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    const text = screen.getByLabelText<HTMLTextAreaElement>("diagnostics bundle").value;
    expect(text).toContain("could not be read (cadre daemon logs exited with 1)");
    expect(text).not.toContain("loading...");
  });

  it("opens the full changelog from the What's new button", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings loadChangelog={async () => [{ version: "0.2.22", date: "2026-10-15", markdown: "Shown from About" }]} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "What's new" }));
    expect(await screen.findByText("Shown from About")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Changelog" })).toBeDefined();
  });
});
