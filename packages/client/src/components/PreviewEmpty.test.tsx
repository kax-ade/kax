import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PreviewEmpty, openPickedFile, parentDirectory, type PreviewOpen } from "./PreviewEmpty.js";
import { stubPathTree } from "../test-support/path-tree-stub.js";

/*
  The picker's VS Code tree renders no rows under jsdom (it is virtualized and jsdom has no layout),
  so the widget alone is stood in for -- the dialog, `Select`, and the path handed back are real.
  Lazy, because `vi.mock` factories hoist above the `const` below.
  See `test-support/path-tree-stub.ts`.
*/
const pathTree = stubPathTree();
vi.mock("./pathTree.js", () => ({
  createPathTree: (...args: Parameters<typeof import("./pathTree.js").createPathTree>) =>
    pathTree.createPathTree(...args),
}));

const SESSION = {
  sessionId: "s-1",
  machineId: "m1",
  vendor: "claude",
  cwd: "/home/u/project",
  name: "",
  status: "idle",
  startedAt: "2026-08-13T00:00:00.000Z",
  lastSeq: -1,
  state: "dead",
} as unknown as SessionSummary;

function stubController() {
  return {
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_machineId: string, path: string) => ({
      machineId: "m1",
      path,
      parent: "/home/u",
      entries: [{ name: "beta.txt", path: `${path}/beta.txt`, isDir: false }],
    })),
  } as unknown as Controller;
}

function mount(options: { session?: boolean; open?: PreviewOpen } = {}) {
  const store = createSessionStore();
  if (options.session !== false) {
    store.setState({ sessions: new Map([[SESSION.sessionId, SESSION]]), activeSessionId: SESSION.sessionId });
  }
  const controller = stubController();
  render(
    <AppProvider value={{ store, controller }}>
      <PreviewEmpty {...(options.open ? { open: options.open } : {})} />
    </AppProvider>,
  );
  return { store, controller };
}

function spyOpen(overrides: Partial<PreviewOpen> = {}): PreviewOpen & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    registerRoot: overrides.registerRoot ?? vi.fn(async (_machineId: string, root: string) => {
      calls.push(`register:${root}`);
      return "cadre://m1/root";
    }),
    openFile: overrides.openFile ?? vi.fn(async (_machineId: string, path: string) => {
      calls.push(`open:${path}`);
    }),
  };
}

describe("PreviewEmpty", () => {
  // The stub outlives each case (its `vi.mock` factory hoists), so "the tree this case opened" needs
  // the slate cleared first.
  beforeEach(() => pathTree.reset());
  it("says why the column is empty and offers the way out of it", () => {
    mount();
    expect(screen.getByText("No file open")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Choose a file..." }) as HTMLButtonElement).disabled).toBe(false);
  });

  /*
   * The picker browses a machine, and with no chat open there is none. Disabled *with the reason
   * on screen*: a button that does nothing when pressed is the failure this replaces.
   */
  it("cannot browse with no chat open, and says so", () => {
    mount({ session: false });
    expect((screen.getByRole("button", { name: "Choose a file..." }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Open a chat first, so there is a machine to browse.")).toBeTruthy();
  });

  it("browses the active session's machine, starting in its folder", async () => {
    const { controller } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Choose a file..." }));
    /*
      The picker now asks for the machine's *roots* and reveals the path down from them, rather than
      listing `initialPath` directly -- a tree holds elements, not strings, so each ancestor has to be
      produced before the next can be found. What the session's folder still decides is where it
      opens, which is what `revealed` records.
    */
    await waitFor(() => expect(controller.browseRoots).toHaveBeenCalledWith("m1", { signal: expect.anything() }));
    await waitFor(() => expect(pathTree.revealed).toContain("/home/u/project"));
  });

  it("registers the folder before opening the file it was picked from", async () => {
    const open = spyOpen();
    mount({ open });
    fireEvent.click(screen.getByRole("button", { name: "Choose a file..." }));
    // Choosing a row then confirming, which is the picker's shape now: the flat list opened a file
    // on the click itself, so there was nothing between pointing at it and acting on it.
    await waitFor(() => expect(pathTree.calls).toHaveLength(1));
    act(() => pathTree.choose("/home/u/project/beta.txt", false));
    fireEvent.click(screen.getByRole("button", { name: /^Select$/ }));

    await waitFor(() => expect(open.calls).toEqual(["register:/home/u/project", "open:/home/u/project/beta.txt"]));
    expect(open.openFile).toHaveBeenCalledWith("m1", "/home/u/project/beta.txt");
  });

  /*
   * The machine is the one the picker was opened for. A chat that moves - or ends, handing the
   * active slot to a chat on another machine - must not turn the row on screen into that machine's
   * spelling of the same path, which is at best missing and at worst a different file.
   */
  it("opens on the machine the picker was opened for, not the one active when a row is clicked", async () => {
    const open = spyOpen();
    const { store } = mount({ open });
    fireEvent.click(screen.getByRole("button", { name: "Choose a file..." }));
    await waitFor(() => expect(pathTree.calls).toHaveLength(1));

    act(() => store.setState({ sessions: new Map([[SESSION.sessionId, { ...SESSION, machineId: "m2" }]]) }));
    act(() => pathTree.choose("/home/u/project/beta.txt", false));
    fireEvent.click(screen.getByRole("button", { name: /^Select$/ }));

    await waitFor(() => expect(open.openFile).toHaveBeenCalledWith("m1", "/home/u/project/beta.txt"));
    expect(open.registerRoot).toHaveBeenCalledWith("m1", "/home/u/project");
  });

  // A file that will not open has to say so *here*: the previewer is the only thing on screen, and
  // a press that silently does nothing is indistinguishable from a broken button.
  it("reports a file that would not open", async () => {
    const open = spyOpen({ openFile: vi.fn(async () => Promise.reject(new Error("NoPermissions (FileSystemError)"))) });
    mount({ open });
    fireEvent.click(screen.getByRole("button", { name: "Choose a file..." }));
    await waitFor(() => expect(pathTree.calls).toHaveLength(1));
    act(() => pathTree.choose("/home/u/project/beta.txt", false));
    fireEvent.click(screen.getByRole("button", { name: /^Select$/ }));

    expect((await screen.findByRole("alert")).textContent).toBe("NoPermissions (FileSystemError)");
  });
});

/**
 * The order is the whole point (see `openPickedFile`), so it is asserted on the call log rather
 * than on the two mocks separately - two `toHaveBeenCalled`s pass whichever way round they ran.
 */
describe("openPickedFile", () => {
  it("registers the folder, then opens", async () => {
    const open = spyOpen();
    await openPickedFile("m1", "/home/u/project/a.ts", open);
    expect(open.calls).toEqual(["register:/home/u/project", "open:/home/u/project/a.ts"]);
  });

  it("does not open a file whose folder could not be registered", async () => {
    const open = spyOpen({ registerRoot: vi.fn(async () => Promise.reject(new Error("no machine"))) });
    await expect(openPickedFile("m1", "/home/u/a.ts", open)).rejects.toThrow("no machine");
    expect(open.openFile).not.toHaveBeenCalled();
  });

  /*
   * The quiet half of the same failure: `registerWorkspaceRoot` answers `undefined` when it
   * registered nothing rather than throwing, and opening anyway would surface the *provider's*
   * refusal - `NoPermissions` - for a folder this client never managed to allow in the first place.
   */
  it("does not open a file whose folder registered nothing", async () => {
    const open = spyOpen({ registerRoot: vi.fn(async () => undefined) });
    await expect(openPickedFile("m1", "/home/u/a.ts", open)).rejects.toThrow("/home/u");
    expect(open.openFile).not.toHaveBeenCalled();
  });
});

describe("parentDirectory", () => {
  it.each([
    ["/home/u/a.ts", "/home/u"],
    ["C:\\Users\\u\\a.ts", "C:\\Users\\u"],
    // A drive root keeps its slash: `C:` alone names the current directory on C:, not a folder.
    ["C:\\a.ts", "C:\\"],
    ["/a.ts", "/"],
    // No separator at all is not a path this picker produces; answering it with "" would register
    // an empty root, which `registerWorkspaceRoot` refuses - so the input is handed back instead.
    ["a.ts", "a.ts"],
  ])("reads %j as %j", (path, parent) => {
    expect(parentDirectory(path)).toBe(parent);
  });
});

/**
 * The right group's empty page is where a subagent opens, so it is where the whole list lives -
 * running and finished, newest first. Omitted, not rendered bare, when the chat has none.
 */
describe("PreviewEmpty subagents", () => {
  function child(sessionId: string, extra: Partial<SessionSummary>): SessionSummary {
    return { ...SESSION, sessionId, parentSessionId: SESSION.sessionId, status: "running", state: "alive", ...extra };
  }

  /** The parent's transcript: `agent-b` still running (its spawn has no result), `agent-a` returned. */
  const PARENT_CALLS: { toolCallId: string; description: string; result?: Record<string, unknown> }[] = [
    { toolCallId: "toolu_a", description: "Refactor the tests", result: { agentId: "a" } },
    { toolCallId: "toolu_b", description: "Write the migration" },
  ];

  function mountWith(children: SessionSummary[], openSubagent = vi.fn()) {
    const store = createSessionStore();
    const events: SessionEventMsg[] = [];
    for (const call of PARENT_CALLS) {
      events.push({
        type: "session.event", sessionId: SESSION.sessionId, seq: events.length, ts: "2026-09-02T10:00:00Z",
        event: { kind: "tool_call", data: { toolCallId: call.toolCallId, name: "Agent", input: { description: call.description } } },
      });
      if (call.result) {
        events.push({
          type: "session.event", sessionId: SESSION.sessionId, seq: events.length, ts: "2026-09-02T10:00:01Z",
          event: { kind: "tool_result", data: { toolCallId: call.toolCallId, output: "done", ...call.result } },
        });
      }
    }
    store.setState({
      sessions: new Map([SESSION, ...children].map((s) => [s.sessionId, s])),
      transcripts: new Map([[SESSION.sessionId, events]]),
      activeSessionId: SESSION.sessionId,
    });
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <PreviewEmpty openSubagent={openSubagent} />
      </AppProvider>,
    );
    return openSubagent;
  }

  /**
   * "Running" is the parent's account - whether its spawn call has returned - never the child's
   * summary: `agent-a` says `running`/`alive` and is listed as ended, because its call came back.
   */
  it("lists every subagent of the active chat, newest first, running by the parent's account", () => {
    mountWith([
      child("agent-a", { name: "Refactor the tests", startedAt: "2026-09-02T10:01:00Z", status: "running", state: "alive" }),
      child("agent-b", { name: "Write the migration", startedAt: "2026-09-02T10:05:00Z", parentToolCallId: "toolu_b", status: "ended", state: "dead" }),
      child("agent-c", { name: "Chase the 401", startedAt: "2026-09-02T10:03:00Z" }),
    ]);

    const rows = screen.getAllByTestId("preview-subagent-row");
    expect(rows.map((row) => row.getAttribute("data-session-id"))).toEqual(["agent-b", "agent-c", "agent-a"]);
    expect(rows[0]!.textContent).toContain("running");
    // No row of the parent's accounts for it, so it is not running whatever its summary claims.
    expect(rows[1]!.textContent).toContain("ended");
    expect(rows[2]!.textContent).toContain("ended");
    expect(screen.getByTestId("preview-subagents").textContent).toContain("Subagents of");
  });

  it("opens a subagent on click", () => {
    const openSubagent = mountWith([child("agent-a", { name: "Refactor the tests" })]);

    fireEvent.click(screen.getByTestId("preview-subagent-row"));

    expect(openSubagent).toHaveBeenCalledWith("agent-a");
  });

  it("shows no section when the chat has no subagents", () => {
    mountWith([]);

    expect(screen.queryByTestId("preview-subagents")).toBeNull();
    // The rest of the empty state is untouched.
    expect(screen.getByText("No file open")).toBeDefined();
  });
});
