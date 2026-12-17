import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { SessionSummary } from "@kax/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { changeLocale, t } from "../i18n/index.js";
import { DEFAULT_LOCALE } from "../i18n/locale.js";
import { formatInstant, SessionProvenance, spawnSourceLine } from "./SessionProvenance.js";

const NOW = Date.parse("2026-09-26T12:00:00.000Z");

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    cwd: "/work",
    name: "",
    status: "ended",
    startedAt: "2026-09-26T09:00:00.000Z",
    modifiedAt: "2026-09-26T11:00:00.000Z",
    lastSeq: -1,
    state: "dead" as const,
    ...over,
  };
}

function renderCard(session: SessionSummary, store = createSessionStore()) {
  render(
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>
      <SessionProvenance session={session} />
    </AppProvider>,
  );
  return store;
}

afterEach(async () => {
  vi.useRealTimers();
  await changeLocale(DEFAULT_LOCALE);
});

describe("spawnSourceLine (#977), one fixture per value", () => {
  const line = (over: Partial<SessionSummary>) => spawnSourceLine(t, over);
  it("names each source the daemon can send", () => {
    expect(line({ spawnSource: "claude-cli" })).toBe("Started from: Claude Code CLI");
    expect(line({ spawnSource: "claude-desktop" })).toBe("Started from: Claude app or IDE");
    expect(line({ spawnSource: "claude-sdk", spawnSourceDetail: "sdk-cli" })).toBe("Started from: Claude Code (claude -p / SDK)");
    expect(line({ spawnSource: "codex-cli" })).toBe("Started from: Codex CLI");
    expect(line({ spawnSource: "codex-desktop" })).toBe("Started from: Codex app or IDE");
    expect(line({ spawnSource: "codex-exec", spawnSourceDetail: "codex_exec · exec" })).toBe("Started from: Codex CLI (exec)");
    expect(line({ spawnSource: "kax" })).toBe("Started in KAX");
    expect(line({ spawnSource: "kax", spawnSourceDetail: "Ann" })).toBe("Started in KAX by Ann");
    expect(line({ spawnSource: "other", spawnSourceDetail: "claude-zed" })).toBe("Started from: another program (claude-zed)");
  });

  it("renders a source from a newer daemon rather than dropping it, and says nothing when nothing was sent", () => {
    expect(line({ spawnSource: "constructor", spawnSourceDetail: "Editor" })).toBe("Started from: another program (Editor)");
    expect(line({ spawnSource: "__proto__" })).toBe("Started from: another program");
    expect(line({ spawnSource: "gemini-app" as SessionSummary["spawnSource"], spawnSourceDetail: "x" })).toBe("Started from: another program (x)");
    expect(line({})).toBeUndefined();
  });

  it("says a branch was branched, and from what (#1027)", () => {
    const branchedFrom = { sessionId: "s-src", machineId: "m", vendor: "claude", method: "seeded", title: "Fix login" } as const;
    expect(line({ spawnSource: "kax", spawnSourceDetail: "Ann", branchedFrom })).toBe("Branched in KAX from Fix login");
    expect(line({ spawnSource: "kax", branchedFrom: { ...branchedFrom, title: undefined } })).toBe("Branched in KAX from another chat");
  });

  it("is localised", async () => {
    await changeLocale("zh-CN");
    expect(line({ spawnSource: "codex-exec" })).toBe("启动方式：Codex 命令行（exec）");
    expect(line({ spawnSource: "kax", spawnSourceDetail: "Ann" })).toBe("由 Ann 在 KAX 中启动");
  });
});

describe("formatInstant", () => {
  it("gives the relative and the absolute time, in the reader's locale", () => {
    const at = formatInstant("2026-09-26T09:00:00.000Z", "en", NOW);
    expect(at?.relative).toBe("3 hours ago");
    expect(at?.absolute).toMatch(/2026/);
    expect(formatInstant("2026-09-26T09:00:00.000Z", "zh-CN", NOW)?.relative).toBe("3小时前");
  });

  it("omits a missing, unparseable or epoch value rather than printing a wrong date", () => {
    expect(formatInstant(undefined, "en", NOW)).toBeUndefined();
    expect(formatInstant("not a date", "en", NOW)).toBeUndefined();
    expect(formatInstant("1970-01-01T00:00:00.000Z", "en", NOW)).toBeUndefined();
  });
});

describe("SessionProvenance", () => {
  it("draws the source, the start and the last activity", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    renderCard(summary({ spawnSource: "codex-exec", automated: true }));
    expect(screen.getByTestId("session-card-source").textContent).toBe("Started from: Codex CLI (exec)");
    expect(screen.getByTestId("session-card-started").textContent).toMatch(/^Started 3 hours ago · /);
    expect(screen.getByTestId("session-card-last-active").textContent).toMatch(/^Last active 1 hour ago · /);
  });

  it("dates a KAX session from its spawn", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    renderCard(summary({ spawnSource: "kax", spawnSourceDetail: "Ann", startedAt: "2026-09-26T11:58:00.000Z", modifiedAt: "2026-09-26T11:58:00.000Z" }));
    expect(screen.getByTestId("session-card-source").textContent).toBe("Started in KAX by Ann");
    expect(screen.getByTestId("session-card-started").textContent).toMatch(/^Started 2 minutes ago · /);
  });

  it("moves the last-active line forward as a live session produces events", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const store = createSessionStore();
    store.setState({ liveEventAt: new Map([["s-1", "2026-09-26T11:59:00.000Z"]]) });
    renderCard(summary({ state: "alive" }), store);
    expect(screen.getByTestId("session-card-last-active").textContent).toMatch(/^Last active 1 minute ago · /);
  });

  it("omits the last-active line when only the start is known, and the source when none was sent", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    renderCard(summary({ modifiedAt: undefined }));
    expect(screen.queryByTestId("session-card-last-active")).toBeNull();
    expect(screen.queryByTestId("session-card-source")).toBeNull();
    expect(screen.getByTestId("session-card-started")).toBeDefined();
  });
});
