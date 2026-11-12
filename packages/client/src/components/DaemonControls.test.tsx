import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import { LocalDaemonContext } from "../daemon/context.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus, MirrorSetting } from "../platform/localDaemon.js";
import { DaemonActions, LocalDaemonSettings, mirrorStatus } from "./DaemonControls.js";

const URL = "ws://127.0.0.1:7878";

/** The label the switch is found by, spelled once so a rewording moves every test with it. */
const MIRROR_LABEL = "mirror sessions started outside CADRE";

const MIRROR_ON: MirrorSetting = { enabled: true, explicit: false, file: "C:/Users/dev/.cadre/config.json" };

function runningStatus(
  startedBy: "app" | "cli" | "foreground" = "app",
  canStop = true,
  // The app's own version, so a fixture that says nothing about skew has none (#995 moved it to 0.1.1).
  protocolVersion = PROTOCOL_VERSION,
  // What `cadred` actually reports: a static Rust binary spawns `claude`/`codex` directly and
  // resolves no interpreter. The fixture used to claim `v22.14.0`, which is why the panel's copy
  // could be wrong about Node for as long as it was.
  nodeVersion = "none",
): DaemonStatus {
  return {
    state: "running",
    url: URL,
    canStop,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy,
      cadreVersion: "0.1.0",
      protocolVersion,
      nodeVersion,
      capabilities: ["claude", "codex"],
    },
  };
}

function controls(overrides: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return {
    available: true,
    status: null,
    paths: { nativeCli: "C:/app/cadre.exe", stateDir: "C:/Users/dev/.cadre", isDev: false },
    busy: null,
    actionError: null,
    logLines: null,
    mirror: null,
    mirrorPending: false,
    start: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
    refresh: vi.fn(),
    loadLogs: vi.fn(),
    revealLog: vi.fn(),
    setMirror: vi.fn(),
    autoRestart: null,
    dismissAutoRestart: vi.fn(),
    addThisMachine: vi.fn(async () => null),
    ...overrides,
  };
}

function mount(node: ReactElement, value: LocalDaemonControls) {
  return render(<LocalDaemonContext.Provider value={value}>{node}</LocalDaemonContext.Provider>);
}

describe("DaemonActions (the DaemonUnavailable actions seam)", () => {
  it("renders nothing where there is no local daemon to manage", () => {
    const { container } = mount(<DaemonActions />, controls({ available: false, status: { state: "stopped", url: URL, canStart: true } }));
    expect(container.textContent).toBe("");
  });

  it("offers Start for a stopped daemon and calls the control library", () => {
    const start = vi.fn();
    mount(<DaemonActions />, controls({ status: { state: "stopped", url: URL, canStart: true }, start }));

    const button = screen.getByLabelText("start daemon");
    expect(button.textContent).toBe("Start daemon");
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("shows a start in flight as a disabled, busy button", () => {
    const start = vi.fn();
    mount(<DaemonActions />, controls({ status: { state: "stopped", url: URL, canStart: true }, busy: "start", start }));

    const button = screen.getByLabelText("start daemon") as HTMLButtonElement;
    expect(button.textContent).toContain("Starting");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(start).not.toHaveBeenCalled();
  });

  it("treats the engine's own starting state as in flight too", () => {
    mount(<DaemonActions />, controls({ status: { state: "starting", url: URL } }));
    expect((screen.getByLabelText("start daemon") as HTMLButtonElement).disabled).toBe(true);
  });

  it("says it is still probing before the first status lands", () => {
    mount(<DaemonActions />, controls({ status: null }));
    expect(screen.getByText(/Checking for a local daemon/)).toBeDefined();
    expect(screen.queryByLabelText("start daemon")).toBeNull();
  });

  it("renders a failure verbatim with its hint, and never offers Start", () => {
    mount(<DaemonActions />, controls({
      status: {
        state: "failed",
        url: URL,
        error: {
          kind: "node-missing",
          message: "CADRE needs Node.js 22 or newer to run the local engine, and couldn't find it.",
          hint: "Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable.",
        },
      },
    }));

    expect(screen.getByText(/couldn't find it/)).toBeDefined();
    expect(screen.getByText(/set CADRE_NODE/)).toBeDefined();
    expect(screen.queryByLabelText("start daemon")).toBeNull();
  });

  it("shows the log tail inline and offers the full tail plus the log folder", () => {
    const loadLogs = vi.fn();
    const revealLog = vi.fn();
    mount(<DaemonActions />, controls({
      status: {
        state: "failed",
        url: URL,
        error: {
          kind: "crash-on-start",
          message: "The engine started and then exited (code 1).",
          hint: "Check the daemon log for the failure that follows the last start banner.",
          logTail: ["2026-08-06T10:00:00.000Z INFO  daemon === start ===", "2026-08-06T10:00:01.000Z FATAL daemon boom"],
        },
      },
      loadLogs,
      revealLog,
    }));

    const tail = screen.getByLabelText("daemon log tail");
    expect((tail as HTMLTextAreaElement).readOnly).toBe(true);
    expect((tail as HTMLTextAreaElement).value).toContain("FATAL daemon boom");

    fireEvent.click(screen.getByLabelText("show full daemon log"));
    expect(loadLogs).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText("open daemon log folder"));
    expect(revealLog).toHaveBeenCalledTimes(1);
  });

  it("does not offer a full tail for a failure that never reached the engine", () => {
    mount(<DaemonActions />, controls({
      status: { state: "failed", url: URL, error: { kind: "node-missing", message: "no Node" } },
    }));

    expect(screen.queryByLabelText("show full daemon log")).toBeNull();
    expect(screen.queryByLabelText("daemon log tail")).toBeNull();
    // The state folder is still reachable: config-unreadable and friends need it (8.4).
    expect(screen.getByLabelText("open daemon log folder")).toBeDefined();
  });

  it("prefers loaded log lines over the tail the failure carried", () => {
    mount(<DaemonActions />, controls({
      status: { state: "failed", url: URL, error: { kind: "crash-on-start", message: "boom", logTail: ["old line"] } },
      logLines: ["fresh line"],
    }));

    const tail = screen.getByLabelText("daemon log tail");
    expect(tail.textContent).toContain("fresh line");
    expect(tail.textContent).not.toContain("old line");
  });

  it("offers a port change instead of a start when something else holds the port", () => {
    const onOpenSettings = vi.fn();
    mount(<DaemonActions onOpenSettings={onOpenSettings} />, controls({
      status: {
        state: "failed",
        url: URL,
        error: {
          kind: "port-in-use",
          message: "Port 7878 is in use by pid 4216 (node.exe), which is not a CADRE daemon.",
          hint: "Change the daemon port (`cadre up --port <n>`) or stop whatever holds it.",
        },
      },
    }));

    expect(screen.getByText(/pid 4216 \(node\.exe\)/)).toBeDefined();
    expect(screen.queryByLabelText("start daemon")).toBeNull();
    fireEvent.click(screen.getByLabelText("change daemon port"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  /**
   * The origin is still shown, and Stop is now offered beside it. Previously this panel named a
   * terminal and refused to act, which left a daemon the app itself had outlived unstoppable from the
   * app - the dead end that withdrew D3's adopt-never-kill rule.
   */
  it("names an adopted foreground daemon and still offers Stop", () => {
    mount(<DaemonActions />, controls({ status: runningStatus("foreground", false) }));

    expect(screen.getByLabelText("daemon origin").textContent)
      .toBe("This daemon was started from a terminal (cadre up, pid 61176), which is watching it.");
    expect(screen.queryByLabelText("stop daemon")).not.toBeNull();
    expect(screen.queryByLabelText("restart daemon")).not.toBeNull();
  });

  it("offers Stop for a daemon this session started", () => {
    const stop = vi.fn();
    mount(<DaemonActions />, controls({ status: runningStatus("app", true), stop }));

    expect(screen.queryByLabelText("daemon origin")).toBeNull();
    fireEvent.click(screen.getByLabelText("stop daemon"));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  // Restart used to require a *version skew* on top of the stop rule, which left a matching daemon
  // with no way to be restarted at all. It is a stop plus a start: the stop rule is the whole gate.
  it("offers Restart wherever Stop is, with no version skew to unlock it", () => {
    const restart = vi.fn();
    mount(<DaemonActions />, controls({ status: runningStatus("app", true), restart }));

    expect(screen.queryByLabelText("daemon protocol skew")).toBeNull();
    fireEvent.click(screen.getByLabelText("restart daemon"));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("reports a refused action", () => {
    mount(<DaemonActions />, controls({
      status: runningStatus("foreground", false),
      actionError: "This daemon was not started by this app, so CADRE will not stop it.",
    }));
    expect(screen.getByText(/will not stop it/)).toBeDefined();
  });
});

describe("LocalDaemonSettings", () => {
  it("shows the same process and storage details wherever the daemon settings are mounted", () => {
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true) }));
    expect(screen.getByText("Process ID")).toBeDefined();
    expect(screen.getByText("Listening port")).toBeDefined();
    expect(screen.getByText("7878")).toBeDefined();
    expect(screen.getByText("State directory")).toBeDefined();
    expect(screen.getByText("Log file")).toBeDefined();
  });

  it("renders nothing where there is no local daemon to manage", () => {
    const { container } = mount(<LocalDaemonSettings />, controls({ available: false, status: runningStatus() }));
    expect(container.textContent).toBe("");
  });

  it("reports a running daemon's identity and offers Stop when this session started it", () => {
    const stop = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), stop }));

    const state = screen.getByLabelText("daemon state");
    expect(state.textContent).toBe("running");
    expect(screen.getByText("61176")).toBeDefined();
    expect(screen.getByText(/claude, codex/)).toBeDefined();

    fireEvent.click(screen.getByLabelText("stop daemon"));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("names the daemon's version as cadred's own, with no Node it does not spawn", () => {
    // The defect: `cadreVersion` *is* the running daemon's version, but the line labelled it
    // `cadre` and then printed `node none (rust cadred 0.0.0)` — the daemon's version smuggled
    // into a field about a runtime it never launches.
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true) }));

    expect(screen.getByLabelText("daemon versions").textContent)
      .toBe(`cadred 0.1.0 · protocol ${PROTOCOL_VERSION} - claude, codex`);
  });

  it("hides the Node segment for a daemon still running the pre-fix build", () => {
    // The upgrade case, and the one that matters most: this app can adopt a `cadre up` started
    // before the fix, which still answers `none (rust cadred 0.0.0)`. Suppressing only the bare
    // sentinel would put the smuggled version straight back on screen, beside the `cadred 0.1.0`
    // that now states it properly.
    mount(<LocalDaemonSettings />, controls({
      status: runningStatus("app", true, PROTOCOL_VERSION, "none (rust cadred 0.0.0)"),
    }));

    expect(screen.getByLabelText("daemon versions").textContent)
      .toBe(`cadred 0.1.0 · protocol ${PROTOCOL_VERSION} - claude, codex`);
  });

  it("says nothing about Node when the engine reports no version at all", () => {
    // `status.info` is a cast over `cadre daemon status --json`, not a validated message, so an
    // engine that omits the field must not turn into `node undefined`.
    mount(<LocalDaemonSettings />, controls({
      status: runningStatus("app", true, PROTOCOL_VERSION, undefined as unknown as string),
    }));

    expect(screen.getByLabelText("daemon versions").textContent)
      .toBe(`cadred 0.1.0 · protocol ${PROTOCOL_VERSION} - claude, codex`);
  });

  it("names the Node a daemon that does spawn Node-based adapters uses", () => {
    // The field is not dead copy: it means "the Node this daemon spawns adapters with", and a
    // daemon with one still reports it.
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true, PROTOCOL_VERSION, "v22.14.0") }));

    expect(screen.getByLabelText("daemon versions").textContent)
      .toBe(`cadred 0.1.0 · protocol ${PROTOCOL_VERSION} · node v22.14.0 - claude, codex`);
  });

  /**
   * #451. `cadred 0.1.0 · protocol 0.1.0` is what *every* build ever made reports, so this line —
   * the one a person reads to find out what they are running — said nothing that could distinguish
   * two engines. The revision is the part that can.
   */
  it("names the revision the engine was built from, when it names one", () => {
    const status = runningStatus("app", true);
    status.info!.build = { commit: "14a58b1", committedAt: "2026-08-25T09:31:02+00:00" };
    mount(<LocalDaemonSettings />, controls({ status }));

    expect(screen.getByLabelText("daemon versions").textContent)
      .toBe(`cadred 0.1.0 · protocol ${PROTOCOL_VERSION} · build 14a58b1 - claude, codex`);
  });

  it("says nothing about a revision the engine does not report", () => {
    // An engine older than the field, or a release built from a source tarball with no git to ask.
    // `build undefined` would be worse than the silence it replaced.
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true) }));
    expect(screen.getByLabelText("daemon versions").textContent).not.toContain("build");
  });

  /**
   * The same warning the sidebar notice carries, in the place a person goes to *act* on the engine.
   *
   * Both surfaces, deliberately: the notice is for the reader who is not looking for it, and this
   * is for the reader who came here on purpose. This one is **not dismissible** — it describes the
   * engine the section is about, and a settings page that hides a fact about its own subject is a
   * settings page you cannot trust.
   */
  it("warns in Settings when the engine predates the app's own build", () => {
    const status = runningStatus("app", true);
    status.info!.build = { commit: "aaaaaaa", committedAt: "2026-08-01T12:00:00+00:00" };
    render(
      <LocalDaemonContext.Provider value={controls({ status })}>
        <LocalDaemonSettings appBuild={{ commit: "bbbbbbb", committedAt: "2026-08-25T12:00:00+00:00" }} />
      </LocalDaemonContext.Provider>,
    );

    const note = screen.getByLabelText("engine build skew").textContent ?? "";
    expect(note).toContain("aaaaaaa");
    expect(note).toContain("bbbbbbb");
    expect(note).toMatch(/restart/i);
  });

  it("stays quiet in Settings about an engine newer than the app", () => {
    const status = runningStatus("app", true);
    status.info!.build = { commit: "ccccccc", committedAt: "2026-08-30T12:00:00+00:00" };
    render(
      <LocalDaemonContext.Provider value={controls({ status })}>
        <LocalDaemonSettings appBuild={{ commit: "bbbbbbb", committedAt: "2026-08-25T12:00:00+00:00" }} />
      </LocalDaemonContext.Provider>,
    );
    expect(screen.queryByLabelText("engine build skew")).toBeNull();
  });

  it("shows the origin of an adopted foreground daemon and offers Stop anyway", () => {
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("foreground", false) }));

    const origin = screen.getByLabelText("daemon origin").textContent;
    expect(origin).toContain("which is watching it");
    // The instruction is gone with the refusal that made it necessary.
    expect(origin).not.toContain("stop it there");
    expect(screen.queryByLabelText("stop daemon")).not.toBeNull();
  });

  it("warns about protocol skew and offers Restart whoever started the daemon", () => {
    const restart = vi.fn();
    const { unmount } = mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true, "0.0.9"), restart }));

    const skew = screen.getByLabelText("daemon protocol skew");
    expect(skew.textContent).toContain("speaks protocol 0.0.9");
    expect(skew.textContent).toContain(`expects ${PROTOCOL_VERSION}`);
    fireEvent.click(screen.getByLabelText("restart daemon"));
    expect(restart).toHaveBeenCalledTimes(1);
    unmount();

    // The skew remedy no longer sends the reader to a terminal: the app can perform the restart for
    // an adopted daemon, so the note says the same thing whoever started it.
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("foreground", false, "0.0.9") }));
    const adoptedSkew = screen.getByLabelText("daemon protocol skew").textContent;
    expect(adoptedSkew).toContain("Restart it to match.");
    expect(adoptedSkew).not.toContain("restart it where you started it");
    expect(screen.queryByLabelText("restart daemon")).not.toBeNull();
  });

  // The settings block is where a user goes to manage the daemon, so the everyday restart - no
  // mismatch, nothing wrong, just start it again - has to be reachable here without one.
  it("offers Restart for a matching daemon this session started", () => {
    const restart = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), restart }));

    expect(screen.queryByLabelText("daemon protocol skew")).toBeNull();
    expect(screen.getByLabelText("stop daemon")).toBeDefined();
    fireEvent.click(screen.getByLabelText("restart daemon"));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("offers Start when nothing is listening", () => {
    const start = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: { state: "stopped", url: URL, canStart: true }, start }));

    expect(screen.getByLabelText("daemon state").textContent).toContain("stopped");
    fireEvent.click(screen.getByLabelText("start daemon"));
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("the mirror switch", () => {
  it("renders the setting and writes the opposite of it when clicked", () => {
    const setMirror = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), mirror: MIRROR_ON, setMirror }));

    const toggle = screen.getByLabelText(MIRROR_LABEL) as HTMLButtonElement;
    expect(toggle.getAttribute("data-state")).toBe("checked");
    fireEvent.click(toggle);
    expect(setMirror).toHaveBeenCalledWith(false);
  });

  it("renders nothing at all until the setting has been read", () => {
    // `null` is "not read yet", which is not the same as off - a switch drawn in the off position
    // over an unknown value is a lie the user would act on.
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), mirror: null }));
    expect(screen.queryByLabelText(MIRROR_LABEL)).toBeNull();
  });

  it("says what mirroring is doing on a daemon that booted with this setting", () => {
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), mirror: MIRROR_ON }));
    const status = screen.getByLabelText("mirror status");
    expect(status.textContent).toContain("read-only");
    expect(status.textContent).not.toContain("Restart");
  });

  it("states that a saved change is not in force yet, and names the remedy", () => {
    // The whole point of choosing a restart-scoped switch over a fake live one: the control must
    // never imply the running daemon stopped mirroring the moment it was clicked.
    mount(<LocalDaemonSettings />, controls({
      status: runningStatus("app", true),
      mirror: { ...MIRROR_ON, enabled: false, explicit: true },
      mirrorPending: true,
    }));

    const status = screen.getByLabelText("mirror status");
    expect(status.textContent).toContain("still mirroring");
    expect(status.textContent).toContain("Restart");
    // ...and the button that does it is in the same block.
    expect(screen.getByLabelText("restart daemon")).toBeDefined();
  });

  it("hedges for a running daemon this app did not start", () => {
    mount(<LocalDaemonSettings />, controls({
      status: runningStatus("foreground", false),
      mirror: MIRROR_ON,
    }));
    expect(screen.getByLabelText("mirror status").textContent).toContain("Saved as on");
  });

  it("promises nothing about a daemon that is not running", () => {
    mount(<LocalDaemonSettings />, controls({
      status: { state: "stopped", url: URL, canStart: true },
      mirror: { ...MIRROR_ON, enabled: false, explicit: true },
    }));

    const status = screen.getByLabelText("mirror status");
    expect(status.textContent).toContain("next daemon");
    expect(status.textContent).not.toContain("Restart");
  });
});

describe("mirrorStatus", () => {
  it("tells the two pending directions apart", () => {
    expect(mirrorStatus(false, true, true, true).message).toContain("still mirroring");
    expect(mirrorStatus(true, true, true, true).message).toContain("not mirroring");
    expect(mirrorStatus(false, true, true, true).pending).toBe(true);
  });

  it("distinguishes a running daemon from the next one", () => {
    expect(mirrorStatus(true, false, true, true).message).toMatch(/appear here/);
    expect(mirrorStatus(true, false, false, false).message).toContain("next daemon");
    expect(mirrorStatus(false, false, true, true).message).toContain("Only sessions CADRE started");
    expect(mirrorStatus(true, false, true, true).pending).toBe(false);
  });

  it("never asks for a restart when nothing is running, whatever `pending` says", () => {
    // `pending` cannot be true with no daemon running *through the hook*, which computes it - but
    // this is the function that owns the promise, so it holds it by construction rather than by
    // trusting its caller. "Restart it" with nothing to restart is an instruction into thin air.
    for (const enabled of [true, false]) {
      const status = mirrorStatus(enabled, true, false, true);
      expect(status.message).toContain("next daemon");
      expect(status.message).not.toContain("Restart");
    }
  });

  it("makes no claim about a daemon this app did not start", () => {
    // The one case the boot value is genuinely unknown: `cadre up --no-mirror` beats the file, and
    // nothing in `daemon.info` reports which won. So the sentence drops to what is actually known -
    // what is saved, and that a restart is what reads it.
    const adopted = mirrorStatus(true, false, true, false);
    expect(adopted.message).toContain("Saved as on");
    expect(adopted.message).not.toMatch(/appear here/);
    expect(mirrorStatus(false, true, true, false).message).not.toContain("still mirroring");
  });
});
