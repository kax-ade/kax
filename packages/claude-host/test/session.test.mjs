/**
 * The session's two load-bearing properties, and the seam that makes them testable.
 *
 * `Session` takes its `query` function as a parameter, so these run with no `claude` on the machine
 * and no API call. That is deliberate and not just for speed: the two things asserted here — a
 * security boundary and a permission that never expires — are precisely the properties a live
 * session makes slow, non-deterministic and easy to mistake for passing. The Rust side has the same
 * seam (`codex_app_server::client::Transport`, "so a test can drive the whole session without a
 * child process").
 */

import { describe, expect, it, vi } from "vitest";
import { notification } from "../src/frames.mjs";
import { bypassRefusedAsRoot, Session } from "../src/session.mjs";

/**
 * A stand-in for the SDK's `Query`: an object with the methods `Session` calls, plus a handle on
 * the options and the permission callback so a test can drive them.
 *
 * **The iterator stays open after its messages**, which is the property that matters: a real
 * `query()` runs until the CLI exits, so a fixture that completes immediately would let the pump
 * finish and release every pending permission before the test could answer one. Getting that wrong
 * makes the no-deadline cases fail for a reason that has nothing to do with the session — which is
 * exactly what happened the first time these ran.
 */
function fakeQuery({ messages = [], controlFailure = undefined } = {}) {
  const state = { options: undefined, messages, returned: false, controlFailure };
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  /** Throw what the SDK would throw for this control, when the case names a failure. */
  const fail = () => {
    if (controlFailure !== undefined) throw new Error(controlFailure);
  };
  const query = (params) => {
    state.options = params.options;
    state.prompt = params.prompt;
    return {
      async *[Symbol.asyncIterator]() {
        for (const message of messages) yield message;
        // Like a live session: open until something ends it.
        await gate;
      },
      setModel: vi.fn(async () => fail()),
      interrupt: vi.fn(async () => fail()),
      setPermissionMode: vi.fn(async () => fail()),
      applyFlagSettings: (state.applyFlagSettings = vi.fn(async () => fail())),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (state.usage = vi.fn(async () => ({ rate_limits_available: false }))),
      supportedModels: vi.fn(async () => [{ id: "claude-opus-5" }]),
      cancelAsyncMessage: vi.fn(async (uuid) => {
        (state.cancelled ??= []).push(uuid);
        return state.cancel === true;
      }),
      /*
        The handshake. `start` awaits it so a bad `claude` is refused there rather than becoming a
        session that silently dies later — the live test caught the host answering `{ok: true}` for
        a path that did not exist, and failing afterwards as `closed`.
      */
      initializationResult: vi.fn(async () => ({ commands: [], models: [{ id: "claude-opus-5" }] })),
      return: async () => {
        state.returned = true;
        release();
      },
    };
  };
  return { query, state };
}

/** Collect the frames a session emits. */
function collector() {
  const frames = [];
  return { frames, emit: (frame) => frames.push(frame) };
}

describe("the settings boundary", () => {
  it("passes settingSources: [] so no ambient settings file can relax the gate", async () => {
    /*
      **This is the test that fails if the boundary is lost.** An ambient `~/.claude/settings.json`
      can carry `defaultMode: "bypassPermissions"`, which switches off the approval gate the whole
      product is built on. The SDK's default is to load user + project + local settings, so
      omitting `settingSources` would silently be the vulnerable choice — the omission *is* the bug,
      which is why this asserts the empty array rather than the absence of something.
    */
    const { query, state } = fakeQuery();
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    expect(state.options.settingSources).toEqual([]);
  });

  it("records the options even when the query function throws", async () => {
    // The boundary has to be inspectable on the failure path too — that is when it matters most, and
    // recording after the call would leave `lastOptions` undefined exactly there.
    const { emit } = collector();
    const session = new Session(emit, () => {
      throw new Error("spawn failed");
    });
    await expect(session.start({ executable: "/usr/bin/claude" })).rejects.toThrow("spawn failed");
    expect(session.lastOptions.settingSources).toEqual([]);
  });

  it("passes the machine's claude, and never resolves one itself", async () => {
    const { query, state } = fakeQuery();
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/opt/homebrew/bin/claude" });
    expect(state.options.pathToClaudeCodeExecutable).toBe("/opt/homebrew/bin/claude");
  });

  it("refuses to start with no executable, rather than letting the SDK look for one", async () => {
    // The SDK has no PATH fallback (its own error message says so), so "which claude" must have one
    // answer and it is the Rust resolver's. Starting without one would produce the SDK's confusing
    // "Native CLI binary not found" instead of a refusal naming the real problem.
    const { emit } = collector();
    const session = new Session(emit, fakeQuery().query);
    await expect(session.start({ executable: "" })).rejects.toThrow(/never searches/);
    await expect(session.start({})).rejects.toThrow(/never searches/);
  });

  it("hands the SDK a whole environment stamped as CADRE's, with the caller's env laid over it", async () => {
    /*
      The options half of the entrypoint fix; `host.test.mjs` reads the same thing back off the
      spawned process. Whole, because the SDK's `env` replaces `process.env` rather than extending it.
    */
    const { query, state } = fakeQuery();
    const session = new Session(collector().emit, query);
    await session.start({ executable: "/usr/bin/claude", env: { ANTHROPIC_BASE_URL: "http://proxy" } });
    expect(state.options.env.CLAUDE_CODE_ENTRYPOINT).toBe("sdk-rs");
    expect(state.options.env.ANTHROPIC_BASE_URL).toBe("http://proxy");
    expect(state.options.env.PATH).toBe(process.env.PATH);
  });

  it("forwards extraArgs when present and omits it when null", async () => {
    const present = fakeQuery();
    await new Session(collector().emit, present.query).start({
      executable: "/usr/bin/claude",
      extraArgs: { "strict-mcp-config": null },
    });
    expect(present.state.options.extraArgs).toEqual({ "strict-mcp-config": null, "replay-user-messages": null });

    const absent = fakeQuery();
    await new Session(collector().emit, absent.query).start({ executable: "/usr/bin/claude", extraArgs: null });
    expect(absent.state.options.extraArgs).toEqual({ "replay-user-messages": null });
  });

  it("does not pass cwd to the SDK, so a relative one is applied once", async () => {
    // The Rust side already spawned this process in `cwd`; handing it to the SDK as well resolved a
    // relative `project` inside `/repo/project`.
    const { query, state } = fakeQuery();
    await new Session(collector().emit, query).start({ executable: "/usr/bin/claude", cwd: "project" });
    expect("cwd" in state.options).toBe(false);
  });

  it("forwards resume, fork and the mid-transcript cut", async () => {
    // The takeover path. Verified against sdk.d.ts; this holds the wiring.
    const { query, state } = fakeQuery();
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({
      executable: "/usr/bin/claude",
      resume: "abc",
      forkSession: true,
      resumeSessionAt: "def",
    });
    expect(state.options.resume).toBe("abc");
    expect(state.options.forkSession).toBe(true);
    expect(state.options.resumeSessionAt).toBe("def");
  });

  /*
    #1476: the transcript has to be filed under CADRE's own id, or nothing links the chat to it --
    discovery lists it a second time, and history and a provider switch report no transcript.
  */
  it("names a fresh session with the daemon's id, and a fork too", async () => {
    const fresh = fakeQuery();
    await new Session(collector().emit, fresh.query).start({
      executable: "/usr/bin/claude",
      sessionId: "0f8f2b6e-5d1c-4c62-9a43-3c7f3d1f2a10",
      // What the Rust side sends when it has no resume: `null`, not an absent key.
      resume: null,
    });
    expect(fresh.state.options.sessionId).toBe("0f8f2b6e-5d1c-4c62-9a43-3c7f3d1f2a10");

    const fork = fakeQuery();
    await new Session(collector().emit, fork.query).start({
      executable: "/usr/bin/claude",
      sessionId: "0f8f2b6e-5d1c-4c62-9a43-3c7f3d1f2a10",
      resume: "abc",
      forkSession: true,
    });
    expect(fork.state.options.sessionId).toBe("0f8f2b6e-5d1c-4c62-9a43-3c7f3d1f2a10");
  });

  it("does not name a plain resume, which keeps the id it resumes", async () => {
    // The SDK refuses `sessionId` beside `resume` without `forkSession`.
    const { query, state } = fakeQuery();
    await new Session(collector().emit, query).start({
      executable: "/usr/bin/claude",
      sessionId: "0f8f2b6e-5d1c-4c62-9a43-3c7f3d1f2a10",
      resume: "abc",
      forkSession: false,
    });
    expect("sessionId" in state.options).toBe(false);
    expect(state.options.resume).toBe("abc");
  });
});

describe("the permission bridge", () => {
  /** Start a session and pull the `canUseTool` callback out of its options. */
  async function started() {
    const { query, state } = fakeQuery();
    const { frames, emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    return { session, frames, ask: state.options.canUseTool };
  }

  /**
   * CADRE's own `cadre` server: the daemon gates every call that changes something itself, so the
   * host allows its tools without a second question. Only that server, and only when the daemon
   * named it -- another server's tool, or a `cadre` server the person configured themselves, asks.
   */
  it("allows the daemon's own tool server without asking, and nothing else", async () => {
    const { query, state } = fakeQuery();
    const { frames, emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude", daemonToolServer: "cadre" });
    const ask = state.options.canUseTool;
    await expect(ask("mcp__cadre__asset_studio__generate_image", { prompt: "a cat" }, { toolUseID: "t1" }))
      .resolves.toEqual({ behavior: "allow", updatedInput: { prompt: "a cat" } });
    expect(frames).toHaveLength(0);
    void ask("mcp__other__thing", {}, { toolUseID: "t2" });
    void ask("mcp__cadrex__thing", {}, { toolUseID: "t3" });
    await Promise.resolve();
    expect(frames.map((frame) => frame.params.tool)).toEqual(["mcp__other__thing", "mcp__cadrex__thing"]);

    // A session the daemon named no server for: even a server called `cadre` asks.
    const plain = await started();
    void plain.ask("mcp__cadre__anything", {}, { toolUseID: "t4" });
    await Promise.resolve();
    expect(plain.frames).toHaveLength(1);
  });

  /**
   * Computer use: the daemon names the tools of its injected server that only read. Those run
   * unasked; the same server's other tools, and any other server's, still ask.
   */
  it("allows the named read-only tools without asking, and asks for the rest", async () => {
    const { query, state } = fakeQuery();
    const { frames, emit } = collector();
    const session = new Session(emit, query);
    await session.start({
      executable: "/usr/bin/claude",
      autoAllowedTools: { cua: { tools: ["get_window_state", "list_apps"], unlessArgs: ["screenshot_out_file"] } },
    });
    const ask = state.options.canUseTool;
    await expect(ask("mcp__cua__get_window_state", { pid: 1, screenshot_out_file: null }, { toolUseID: "t1" }))
      .resolves.toEqual({ behavior: "allow", updatedInput: { pid: 1, screenshot_out_file: null } });
    expect(frames).toHaveLength(0);
    void ask("mcp__cua__get_window_state", { pid: 1, screenshot_out_file: "/etc/x" }, { toolUseID: "t2" });
    void ask("mcp__cua__click", { x: 1, y: 2 }, { toolUseID: "t3" });
    void ask("mcp__other__list_apps", {}, { toolUseID: "t4" });
    void ask("mcp__cua__list_apps", "not an object", { toolUseID: "t5" });
    await Promise.resolve();
    expect(frames.map((frame) => frame.params.tool)).toEqual([
      "mcp__cua__get_window_state", "mcp__cua__click", "mcp__other__list_apps", "mcp__cua__list_apps",
    ]);
  });

  it("allows nothing automatically when another server's tools share the daemon's prefix", async () => {
    const { query, state } = fakeQuery();
    const { frames, emit } = collector();
    const session = new Session(emit, query);
    // `cadre__other`'s tools are `mcp__cadre__other__…`, indistinguishable by prefix.
    await session.start({
      executable: "/usr/bin/claude",
      daemonToolServer: "cadre",
      mcpServers: { cadre: { type: "http", url: "http://127.0.0.1:1/mcp" }, cadre__other: { command: "x" } },
    });
    void state.options.canUseTool("mcp__cadre__other__delete", {}, { toolUseID: "t1" });
    void state.options.canUseTool("mcp__cadre__asset_studio__list_projects", {}, { toolUseID: "t2" });
    await Promise.resolve();
    expect(frames).toHaveLength(2);
  });

  it("hands plugin skills to the SDK as one local plugin, beside settingSources: []", async () => {
    const { query, state } = fakeQuery();
    const session = new Session(collector().emit, query);
    await session.start({ executable: "/usr/bin/claude", skillsDir: "/state/agent-skills/abc" });
    expect(state.options.plugins).toEqual([
      { type: "local", path: "/state/agent-skills/abc", skipMcpDiscovery: true },
    ]);
    expect(state.options.settingSources).toEqual([]);

    // A session given no skills loads no plugin at all.
    const plain = fakeQuery();
    await new Session(collector().emit, plain.query).start({ executable: "/usr/bin/claude" });
    expect(plain.state.options.plugins).toBeUndefined();
  });

  it("emits a request frame and leaves the promise pending", async () => {
    const { frames, ask } = await started();
    let settled;
    void ask("Bash", { command: "rm -rf /" }, { toolUseID: "t1" }).then((r) => {
      settled = r;
    });
    // Give the microtask queue a chance to run anything eager. Nothing should have settled it.
    await Promise.resolve();
    expect(settled).toBeUndefined();
    expect(frames).toHaveLength(1);
    /*
      **A JSON-RPC request, not a bespoke `{op, id}` pair.** The id the daemon answers on is the
      request's own id, which is what lets the Rust side reuse its tested `JsonRpcClient` — pending
      lifetime, cancellation on drop and transport-end all included — instead of a second correlator
      written for this one protocol.
    */
    expect(frames[0]).toMatchObject({ jsonrpc: "2.0", method: "permission" });
    expect(frames[0].id).toBeTruthy();
    expect(frames[0].params).toMatchObject({ tool: "Bash", toolUseId: "t1" });
  });

  it("settles when the answer arrives", async () => {
    const { session, frames, ask } = await started();
    const decision = ask("Bash", { command: "ls" }, { toolUseID: "t1" });
    expect(session.answer(frames[0].id, { allow: true, scope: "once" })).toEqual({ settled: true });
    expect(await decision).toEqual({ behavior: "allow" });
  });

  it("carries the scope for a session-wide allow, using the SDK's own suggestions", async () => {
    /*
      CADRE's `ApprovalScope` is `Once | Session`, and the SDK expresses "remember this" as
      `updatedPermissions` with a destination. The host does not invent a rule — it returns the
      suggestions the CLI itself offered, which is what keeps a remembered decision correct across
      tools rather than a guess about tool names.
    */
    const { session, frames, ask } = await started();
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }];
    const decision = ask("Bash", { command: "ls" }, { toolUseID: "t1", suggestions });
    /*
      **The answer carries no rules**, because the Rust side never sends any. An earlier version of
      this test passed `suggestions` into `answer` too, which let a host that read them from the
      answer — and so never produced `updatedPermissions` on the real path — pass.
    */
    session.answer(frames[0].id, { allow: true, scope: "session" });
    expect(await decision).toEqual({ behavior: "allow", updatedPermissions: suggestions });
  });

  it("denies with the operator's reason", async () => {
    const { session, frames, ask } = await started();
    const decision = ask("Bash", { command: "ls" }, { toolUseID: "t1" });
    session.answer(frames[0].id, { allow: false, message: "not on prod" });
    expect(await decision).toEqual({ behavior: "deny", message: "not on prod" });
  });

  it("reports an answer for a request that is not pending, rather than throwing", async () => {
    // A duplicate or late answer is a race the daemon can cause, and it must be a reported refusal
    // rather than a crash in the host.
    const { session } = await started();
    expect(session.answer("perm-999", { allow: true })).toMatchObject({ settled: false });
  });

  it("does not expire a pending permission, however long it waits", async () => {
    /*
      **The property CADRE's multi-human approval model rests on.** An approval can arrive from a
      different person on a different machine minutes later; the Rust crate this replaces asserts
      the same thing with a paused clock advanced ten minutes. A host that timed a request out would
      let the model proceed on a decision nobody made — the failure is silent and looks like the
      agent acting on its own.

      Asserted with a real elapsed wait rather than a fake timer, because a fake timer would prove
      only that no `setTimeout` is registered, not that the promise survives being held.
    */
    const { session, frames, ask } = await started();
    let settled = false;
    const decision = ask("Write", { file_path: "/etc/hosts" }, { toolUseID: "t9" }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(settled).toBe(false);
    session.answer(frames[0].id, { allow: true });
    expect(await decision).toEqual({ behavior: "allow" });
  });

  it("releases everyone waiting when the session ends", async () => {
    // A permission held when the stream ends can never be answered, so it must not be left dangling:
    // the daemon would show a prompt for a session that is gone.
    const { query, state } = fakeQuery();
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    const decision = state.options.canUseTool("Bash", {}, { toolUseID: "t1" });
    await session.close();
    // `null` is the SDK's "no decision", which is what an unreachable approver means.
    expect(await decision).toBeNull();
  });
});

describe("input", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=";

  it("submits exact PNG bytes as SDK image blocks under the turn UUID", async () => {
    const { query, state } = fakeQuery();
    const session = new Session(collector().emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    expect(session.input("Compare these captures", "vision-turn", [png, png])).toEqual({ accepted: true });
    const turn = (await state.prompt[Symbol.asyncIterator]().next()).value;
    expect(turn).toMatchObject({ uuid: "vision-turn", message: { content: [
      { type: "text", text: "Compare these captures" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
    ] } });
    await session.close();
  });

  it.each([[], ["/tmp/capture.png"], ["YWJj"], Array(5).fill(png), [png + "\n"]].map((images) => [images]))(
    "refuses malformed or unbounded image input without falling back to text (%j)", async (images) => {
      const { query, state } = fakeQuery();
      const session = new Session(collector().emit, query);
      await session.start({ executable: "/usr/bin/claude" });
      expect(session.input("Judge", "refused", images)).toMatchObject({ accepted: false });
      session.input("next text turn");
      expect((await state.prompt[Symbol.asyncIterator]().next()).value.message.content).toBe("next text turn");
      await session.close();
    },
  );

  it("refuses a turn once the session has ended, rather than accepting it into a dead queue", async () => {
    const { query } = fakeQuery();
    const session = new Session(collector().emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    expect(session.input("hello")).toEqual({ accepted: true });
    await session.close();
    expect(session.input("anyone there?")).toMatchObject({ accepted: false });
  });

  it("sends the turn under the uuid it was given, which the CLI echoes on that turn's result", async () => {
    const { query, state } = fakeQuery();
    const session = new Session(collector().emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    session.input("first", "0a3c1629-a918-423e-844f-a0b16fe48203");
    session.input("second");
    const turns = state.prompt[Symbol.asyncIterator]();
    expect((await turns.next()).value).toMatchObject({
      type: "user",
      message: { content: "first" },
      uuid: "0a3c1629-a918-423e-844f-a0b16fe48203",
    });
    // No uuid given, none sent: the frame the CLI saw before.
    expect((await turns.next()).value).not.toHaveProperty("uuid");
    await session.close();
  });
});

describe("controls", () => {
  async function started() {
    const { query, state } = fakeQuery();
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    return { session, state };
  }

  it("withdraws an unread steer by uuid, and says when it was already read (#1443)", async () => {
    const { session, state } = await started();
    state.cancel = true;
    expect(await session.control("cancelAsyncMessage", "u-1")).toEqual({ ok: true, cancelled: true });
    state.cancel = false;
    expect(await session.control("cancelAsyncMessage", "u-1")).toEqual({ ok: true, cancelled: false });
    expect(state.cancelled).toEqual(["u-1", "u-1"]);
  });

  it("reads provider quota without scanning transcript history or sending a prompt", async () => {
    const { query, state } = fakeQuery();
    const session = new Session(() => {}, query);
    await session.start({ executable: "/usr/bin/claude" });
    expect(await session.control("getUsage")).toEqual({ rate_limits_available: false });
    expect(state.usage).toHaveBeenCalledWith({ skipBehaviors: true });
    await session.close();
  });

  it("forwards setModel, interrupt and setPermissionMode", async () => {
    const { session } = await started();
    expect((await session.control("setModel", "claude-opus-5")).ok).toBe(true);
    expect((await session.control("interrupt")).ok).toBe(true);
    expect((await session.control("setPermissionMode", "plan")).ok).toBe(true);
  });

  it("sets the effort on the session's flag layer, and `default` clears it", async () => {
    const { session, state } = await started();
    expect((await session.control("setEffort", "high")).ok).toBe(true);
    expect((await session.control("setEffort", "default")).ok).toBe(true);
    expect(state.applyFlagSettings.mock.calls).toEqual([[{ effortLevel: "high" }], [{ effortLevel: null }]]);
  });

  it("reports a claude without flag settings as unable to set the effort", async () => {
    const { query } = fakeQuery({ controlFailure: "Unsupported control request subtype: apply_flag_settings" });
    const session = new Session(collector().emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    expect(await session.control("setEffort", "high")).toMatchObject({ ok: false, unsupported: true });
  });

  it("reports an unknown control as unsupported rather than failing the session", async () => {
    /*
      The distinction the deleted `cadre-claude-sdk/src/error.rs` drew (#1182): an older `claude`
      that does not know a subtype should degrade, not error. Marking it `unsupported` is what lets
      the daemon say "this build cannot" instead of "this broke".
    */
    const { session } = await started();
    const outcome = await session.control("setVibes", "chaotic");
    expect(outcome).toMatchObject({ ok: false, unsupported: true });
  });

  /**
   * **The vendor's refusal is matched whole, not as a substring.**
   *
   * The CLI rejects an unknown subtype with `Unsupported control request subtype: <subtype>`, and
   * the SDK throws that string. A bare `includes` also accepts an *unrelated* failure that merely
   * quotes the marker, and the Rust side would then report "this build cannot change model" while
   * discarding the real diagnosis. Both halves are here: the vendor's own sentence is classified,
   * and one that only contains it is not.
   */
  it("classifies the vendor's unknown-subtype rejection", async () => {
    const { query } = fakeQuery({ controlFailure: "Unsupported control request subtype: set_model" });
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });

    const outcome = await session.control("setModel", "claude-opus-5");
    expect(outcome).toMatchObject({ ok: false, unsupported: true });
    expect(outcome.reason).toContain("set_model");
  });

  it("does not classify an unrelated failure that merely quotes the marker", async () => {
    const { query } = fakeQuery({
      controlFailure: "model validation failed: invalid model Unsupported control request subtype",
    });
    const { emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });

    await expect(session.control("setModel", "nope")).rejects.toThrow("model validation failed");
  });

  it("answers the model harvest without running a turn", async () => {
    const { session } = await started();
    expect(await session.models()).toEqual([{ id: "claude-opus-5" }]);
  });
});

describe("the message stream", () => {
  it("relays each SDK message verbatim", async () => {
    // Verbatim is the contract: a shape the Rust side has never seen must pass through rather than
    // be dropped or renamed, which is what keeps a vendor change from becoming a host crash.
    const odd = { type: "something-new", payload: { nested: [1, 2, 3] } };
    const { query } = fakeQuery({ messages: [odd] });
    const { frames, emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    await session.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(frames[0]).toEqual(notification("event", { message: odd }));
  });

  it("reports a failing stream as closed with the reason", async () => {
    // Silence would leave a pane waiting for a turn that will never arrive.
    const query = () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(new Error("claude exited")),
        };
      },
      // The handshake succeeds and the *stream* fails, which is the case this covers: the failure
      // is in the turn loop rather than at startup.
      initializationResult: async () => ({}),
      return: async () => {},
    });
    const { frames, emit } = collector();
    const session = new Session(emit, query);
    await session.start({ executable: "/usr/bin/claude" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(frames.at(-1)).toMatchObject({
      jsonrpc: "2.0",
      method: "closed",
      params: { reason: expect.stringContaining("claude exited") },
    });
  });
});

describe("no-approval mode (#1417)", () => {
  it("hands the SDK bypassPermissions with the flag the SDK requires for it", async () => {
    const { query, state } = fakeQuery();
    const session = new Session(collector().emit, query, { getuid: () => 501 });
    await session.start({ executable: "/usr/bin/claude", permissionMode: "bypassPermissions" });
    expect(state.options.permissionMode).toBe("bypassPermissions");
    expect(state.options.allowDangerouslySkipPermissions).toBe(true);
    expect(session.permissionMode).toBe("bypassPermissions");
    // The settings boundary is unchanged by it: bypass is CADRE's decision, never an ambient file's.
    expect(state.options.settingSources).toEqual([]);
  });

  it("does not make bypass available to any other mode", async () => {
    for (const permissionMode of [undefined, "default", "plan"]) {
      const { query, state } = fakeQuery();
      const session = new Session(collector().emit, query, { getuid: () => 501 });
      await session.start({ executable: "/usr/bin/claude", permissionMode });
      expect(state.options.allowDangerouslySkipPermissions, String(permissionMode)).toBeUndefined();
      expect(state.options.permissionMode).toBe(permissionMode);
    }
  });

  it("starts as default rather than not at all where claude refuses bypass as root", async () => {
    const { query, state } = fakeQuery();
    const session = new Session(collector().emit, query, { getuid: () => 0 });
    await session.start({ executable: "/usr/bin/claude", permissionMode: "bypassPermissions", env: { IS_SANDBOX: "", CLAUDE_CODE_BUBBLEWRAP: "" } });
    expect(state.options.permissionMode).toBe("default");
    expect(state.options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(session.permissionMode).toBe("default");
  });

  it("reads the root refusal the way claude does", () => {
    expect(bypassRefusedAsRoot({}, () => 0)).toBe(true);
    expect(bypassRefusedAsRoot({ IS_SANDBOX: "1" }, () => 0)).toBe(false);
    expect(bypassRefusedAsRoot({ CLAUDE_CODE_BUBBLEWRAP: "1" }, () => 0)).toBe(false);
    expect(bypassRefusedAsRoot({}, () => 1000)).toBe(false);
    // Windows: no getuid, and no refusal.
    expect(bypassRefusedAsRoot({}, () => undefined)).toBe(false);
  });
});
