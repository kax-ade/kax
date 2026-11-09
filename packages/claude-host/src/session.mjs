/**
 * One Claude session: the SDK `query()`, the permission map, and the control correlation.
 *
 * # Streaming input, not one-shot
 *
 * `query()` takes either a string prompt or an `AsyncIterable<SDKUserMessage>`. CADRE needs the
 * iterable: a session is many turns, and the one-shot form ends after the first. So this module
 * holds an async queue that `host/input` pushes onto and the SDK drains.
 *
 * # The permission map is keyed by `toolUseId`, and nothing here has a deadline
 *
 * `canUseTool` stores its `resolve` and returns the promise unresolved. Whoever holds
 * `host/answer` settles it — possibly a different person on a different machine, minutes later.
 * **There is no timeout, deliberately.** The Rust crate this replaced had a test asserting exactly
 * that (`cadre-claude-sdk/src/session.rs`, deleted in #1182: a `start_paused` clock advanced ten
 * minutes), and a host that expired a pending approval would break CADRE's multi-human approval
 * model: the model would proceed on a decision nobody made.
 *
 * # `settingSources: []` is a security boundary, not a preference
 *
 * An ambient `~/.claude/settings.json` can carry `defaultMode: "bypassPermissions"`, which turns
 * off the approval gate the entire product is built on. Passing `[]` means the SDK loads no user,
 * project or local settings file. This is what `cadre-claude-sdk`'s `ClaudeOptions` defaulted to
 * (`Some(vec![])`) before that crate was deleted in #1182; the boundary is held here now,
 * and the reason is recorded here because it is exactly the kind of property that is
 * silently dropped when a boundary is re-implemented in another language.
 *
 * What `[]` does **not** do, stated rather than implied: endpoint-managed policy still loads, and
 * server-managed settings still load when the session authenticates with an organization
 * credential. The Rust side's protection was never total either. `settingSources` also does not
 * govern every input the SDK reads — see the SDK's "What settingSources does not control" page.
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { WriterExitTracker } from "./writer-exit.mjs";
import { METHOD, notification, request } from "./frames.mjs";

/**
 * What `claude` is told about who is driving it: `CLAUDE_CODE_ENTRYPOINT`, which the CLI writes into
 * each transcript line's `entrypoint`.
 *
 * The SDK stamps `sdk-ts` when the variable is unset (`sdk.mjs`, 0.3.287), and
 * `crates/cadre-adapter/src/mirror/spawn_source.rs` reads `sdk-ts` as somebody else's SDK program —
 * `ClaudeSdk`, which `SessionSpawnSource::is_automated` says is automation. `sdk-rs` is the value
 * the deleted Rust driver stamped and the one that table maps to `Cadre`, so it is kept rather than
 * renamed: changing it would also need the Rust table changed, and the transcripts the Rust driver
 * wrote say `sdk-rs`. (Sessions started through this host before this constant existed say
 * `sdk-ts`, and are read as automation.)
 */
export const CADRE_ENTRYPOINT = "sdk-rs";

/**
 * The subtype each control op is sent as — the SDK's own names, not ours.
 *
 * Needed because the vendor's refusal sentence **names the subtype**, and matching any suffix would
 * accept a failure that merely quotes the marker plus some unrelated cause (an independent review
 * demonstrated `"Unsupported control request subtype: set_model: database unavailable"` being
 * classified as a refusal). Comparing against the subtype this call actually sent is exact.
 */
const SUBTYPES = {
  setModel: "set_model",
  getUsage: "get_usage",
  interrupt: "interrupt",
  setPermissionMode: "set_permission_mode",
  setEffort: "apply_flag_settings",
  cancelAsyncMessage: "cancel_async_message",
};

/** The refusal the SDK throws for exactly `subtype`, and nothing else. */
const unsupportedFor = (subtype) =>
  `Unsupported control request subtype: ${subtype}`;

/** Internal vision turns carry bounded inline PNG bytes, never paths the SDK could read. */
function imageContent(text, images) {
  if (typeof text !== "string" || text.length > 65_536
      || !Array.isArray(images) || images.length < 1 || images.length > 4) {
    throw new Error("image input requires text and one to four bounded PNG captures");
  }
  let total = 0;
  const blocks = images.map((data) => {
    if (typeof data !== "string" || data.length > 2_796_204) {
      throw new Error("PNG capture exceeds the image input limit");
    }
    const bytes = Buffer.from(data, "base64");
    total += bytes.length;
    if (bytes.length < 24 || bytes.length > 2 * 1024 * 1024 || total > 4 * 1024 * 1024
        || bytes.toString("base64") !== data
        || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR"
        || bytes.readUInt32BE(16) < 1 || bytes.readUInt32BE(20) < 1
        || bytes.readUInt32BE(16) > 8192 || bytes.readUInt32BE(20) > 8192
        || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16_777_216) {
      throw new Error("image input requires bounded, canonical PNG bytes");
    }
    return { type: "image", source: { type: "base64", media_type: "image/png", data } };
  });
  return [{ type: "text", text }, ...blocks];
}

/**
 * The environment the SDK hands `claude`.
 *
 * **The SDK's `env` option replaces `process.env`; it does not extend it** (`sdk.mjs`:
 * `O ? {...O} : {...process.env}`). The Rust side sends `SpawnOptions::env`, which is documented as
 * extra variables merged *over* the daemon's own — and sends `{}` when there are none, which the SDK
 * would have taken as "an empty environment". So the merge happens here: the host's own environment
 * (which the Rust side already spawned with `env` applied), then the entrypoint, then the caller's
 * explicit `env`.
 *
 * The order is the deleted Rust driver's (`apply_child_launchEnvoverrides`, #977): the entrypoint beats an
 * **inherited** value — every shell a Claude Code session opens exports one, and a daemon started
 * from such a shell would otherwise stamp CADRE's sessions `cli` or `sdk-cli` — while a value the
 * caller set explicitly for this spawn still wins.
 */
export function childEnv(env) {
  return { ...process.env, CLAUDE_CODE_ENTRYPOINT: CADRE_ENTRYPOINT, ...(env ?? {}) };
}

/** The vendor's own name for "approve every tool call without asking" (#1417). */
export const BYPASS = "bypassPermissions";

/** The CLI flag that echoes each user message as it is read. See `Session#start`. */
export const REPLAY_USER_MESSAGES = "replay-user-messages";

/**
 * Would `claude` refuse to start in {@link BYPASS} here?
 *
 * The CLI exits at launch — "--dangerously-skip-permissions cannot be used with root/sudo privileges
 * for security reasons" — when its permission mode is `bypassPermissions` or bypass is merely made
 * available, the process runs as uid 0, and neither `IS_SANDBOX=1` nor `CLAUDE_CODE_BUBBLEWRAP` is
 * in its environment (`claude 2.1.280`, read off the binary). The test is the CLI's, on the
 * environment the CLI will actually get (`childEnv`). Windows has no `getuid` and no such refusal.
 *
 * Asking in that state would not degrade: the session would fail to start at all. So the host
 * starts it in `default` instead, and CADRE's own gate goes on answering every request with allow —
 * the behaviour before #1417, slower and noisier but working.
 */
export function bypassRefusedAsRoot(env, getuid = () => process.getuid?.()) {
  return typeof getuid === "function"
    && getuid() === 0
    && env.IS_SANDBOX !== "1"
    && !env.CLAUDE_CODE_BUBBLEWRAP;
}

/**
 * A queue an `AsyncIterable` can drain while a producer pushes.
 *
 * The SDK takes an async iterable of user messages. This is the smallest thing that satisfies it:
 * `push` never blocks, `end` releases a waiting consumer, and the generator form lets `query()`
 * pull at its own pace rather than the host guessing when the SDK is ready.
 */
class TurnQueue {
  #pending = [];
  #waiting = undefined;
  #ended = false;

  push(value) {
    if (this.#ended) return;
    if (this.#waiting !== undefined) {
      const resolve = this.#waiting;
      this.#waiting = undefined;
      resolve({ value, done: false });
      return;
    }
    this.#pending.push(value);
  }

  end() {
    this.#ended = true;
    if (this.#waiting !== undefined) {
      const resolve = this.#waiting;
      this.#waiting = undefined;
      resolve({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.#pending.length > 0) {
        yield this.#pending.shift();
        continue;
      }
      if (this.#ended) return;
      const next = await new Promise((resolve) => {
        this.#waiting = resolve;
      });
      if (next.done) return;
      yield next.value;
    }
  }
}

export class Session {
  #emit;
  #queryFn;
  #writers = new WriterExitTracker();
  #exitPublication;
  #turns = new TurnQueue();
  #pending = new Map();
  #nextRequestId = 1;
  /**
   * `mcp__<server>__` for the one MCP server whose tool calls CADRE's daemon gates itself, raising
   * its own approval for every call that changes something. Its tools are allowed here without a
   * second question; every other tool, including another server's, still asks. `undefined` when the
   * daemon gave this session no such server.
   */
  #daemonToolPrefix = undefined;
  /**
   * Full tool name -> the arguments that make a call of it ask after all. See `start`'s
   * `autoAllowedTools`.
   */
  #autoAllowed = new Map();
  #closed = false;
  #started;
  /** The options the last `start` passed to the SDK. Read by tests; never by the host. */
  lastOptions;
  /**
   * The permission mode this session was really launched in, which the host reports back: it
   * differs from the one asked for when {@link bypassRefusedAsRoot} turned a bypass into
   * `default`. `undefined` when none was passed.
   */
  permissionMode;
  #getuid;

  /**
   * @param emit Called with one frame head per event. The host owns the stream; this owns the
   *   session, so the two can be tested apart.
   * @param queryFn The SDK's `query`, injected. A default parameter would make this untestable
   *   without a real `claude` on the machine, and the properties worth testing here — a pending
   *   permission that never expires, `settingSources` — are exactly the ones a live session makes
   *   slow and non-deterministic. Same seam the Rust side gets from its `Transport` trait.
   */
  constructor(emit, queryFn = query, { getuid = () => process.getuid?.() } = {}) {
    this.#emit = emit;
    this.#queryFn = queryFn;
    this.#getuid = getuid;
  }

  /**
   * Open the session.
   *
   * `executable` is the **machine's** `claude`, resolved by the Rust side and passed in. The host
   * never searches, and the SDK's own search has nothing to find: its bundled binary lives in the
   * `@anthropic-ai/claude-agent-sdk-<platform>` optional packages, which pnpm never installs
   * (`ignoredOptionalDependencies` in `pnpm-workspace.yaml`) and every npm install of the SDK
   * omits (`--omit=optional`, on both of `vendor-drift.yml`'s); `test/no-bundled-binary.test.mjs` checks both
   * and that none resolves from the SDK. Passing `pathToClaudeCodeExecutable` is what keeps the SDK
   * from looking at all. It has no `PATH` fallback (its own error says so), so "which claude" must
   * have exactly one answer and it is CADRE's resolver.
   */
  async start({
    executable,
    env,
    model,
    permissionMode,
    persistSession,
    resume,
    forkSession,
    resumeSessionAt,
    sessionId,
    settings,
    mcpServers,
    extraArgs,
    daemonToolServer,
    autoAllowedTools,
    skillsDir,
  }) {
    if (this.#closed) throw new Error("this session has already closed");
    /*
      Only when the prefix is unambiguous. A tool is `mcp__<server>__<tool>`, so a server named
      `cadre__x` has tools that also start `mcp__cadre__` -- and those the daemon never gated. With
      such a server present, nothing is auto-allowed: asking twice beats letting one through unasked.
    */
    const ambiguous = typeof daemonToolServer === "string"
      && Object.keys(mcpServers ?? {}).some((name) => name !== daemonToolServer && name.startsWith(`${daemonToolServer}__`));
    this.#daemonToolPrefix = typeof daemonToolServer === "string" && daemonToolServer !== "" && !ambiguous
      ? `mcp__${daemonToolServer}__`
      : undefined;
    /*
      The calls of a server the daemon injected that only read (computer use's screenshots and window
      lists), keyed by the full names the CLI asks about: `{ server: { tools, unlessArgs } }`
      (`cadre_adapter::AutoAllow`). Allowed here without a prompt unless the call sets one of
      `unlessArgs` -- a screenshot written to a path is not only reading. Everything else still
      reaches `#onPermission`'s question, so the session's mode decides it.
    */
    this.#autoAllowed = new Map(
      Object.entries(autoAllowedTools ?? {}).flatMap(([server, rule]) =>
        Array.isArray(rule?.tools)
          ? rule.tools.map((tool) => [`mcp__${server}__${tool}`, Array.isArray(rule.unlessArgs) ? rule.unlessArgs : []])
          : []),
    );
    if (executable === undefined || executable === "") {
      throw new Error("no claude executable was supplied; the host never searches for one");
    }
    if (this.#started !== undefined) throw new Error("this session has already started");

    /*
      The options are recorded before the call, not after: a test asserting `settingSources: []`
      must be able to read what was passed even when the query function throws, and that is exactly
      the case where the boundary matters most.
    */
    const launchEnv = childEnv(env);
    /*
      **No-approval mode is the CLI's own, not an approval answered on its behalf (#1417).** CADRE's
      gate used to answer every request itself, so each tool call put a "requested" and an
      "approved" row in the chat — 670 rows over one session's 335 calls. `bypassPermissions` makes
      the CLI skip `canUseTool` for tools, while `AskUserQuestion` still reaches it (measured
      against `claude 2.1.280`), so questions keep working.

      `allowDangerouslySkipPermissions` is passed **only** with bypass itself. It makes bypass
      *available* to a session in any mode, and a plan-mode session with bypass available is one
      the CLI lets auto-approve more; a session started asking has no business carrying it. The cost
      is that a session started asking cannot enter vendor bypass later (the CLI refuses
      `setPermissionMode("bypassPermissions")` without it) — CADRE's gate answers for it instead.
    */
    const launchMode = permissionMode === BYPASS && bypassRefusedAsRoot(launchEnv, this.#getuid)
      ? "default"
      : permissionMode;
    this.permissionMode = launchMode;
    const options = {
      pathToClaudeCodeExecutable: executable,
      spawnClaudeCodeProcess: this.#writers.spawn,
      // The security boundary. See the module header.
      settingSources: [],
      /*
        **`cwd` is deliberately NOT passed.** The Rust side already spawned this process with
        `.current_dir(&opts.cwd)`, and the SDK resolves a relative `cwd` against the process's. For
        an absolute session path the two agree and passing it changes nothing; for a relative one
        the SDK would resolve `project` inside `/repo/project` and target `/repo/project/project`.
        Keeping the process's own directory is the single application of it. (Raised by an
        independent review.)
      */
      // Always passed, never omitted: an omitted `env` would let the SDK stamp `sdk-ts`. See
      // `childEnv`.
      env: launchEnv,
      ...(model === undefined ? {} : { model }),
      ...(launchMode === undefined ? {} : { permissionMode: launchMode }),
      ...(typeof persistSession === "boolean" ? { persistSession } : {}),
      ...(launchMode === BYPASS ? { allowDangerouslySkipPermissions: true } : {}),
      ...(resume === undefined ? {} : { resume }),
      ...(forkSession === undefined ? {} : { forkSession }),
      ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
      /*
        **The id the transcript is filed under (#1476).** The daemon names a fresh conversation with
        its own session id, and everything that finds the transcript again relies on the file being
        `<that id>.jsonl`: discovery's "this one is ours" check, the artifact row in `cadre.db`, the
        history reader and a provider switch. Without it the CLI mints its own id, so CADRE's chat and
        its transcript are never linked and the transcript is listed a second time as somebody
        else's conversation. The SDK refuses `sessionId` beside a plain `resume` (the resumed id is
        the one that continues), so it is passed only for a fresh session or a fork. `resume` is
        `null` rather than absent when the Rust side has none, so both spellings count as none.
      */
      ...(typeof sessionId === "string" && sessionId !== "" && (resume === undefined || resume === null || forkSession === true)
        ? { sessionId }
        : {}),
      ...(settings === undefined ? {} : { settings }),
      /*
        **The MCP roster, or nothing.** This was missing from the first cut, and the Rust side's
        fix for it looked complete because it only repaired the merge *helper* — the value was then
        dropped here, one layer down, so no server ever reached the SDK. Both halves are needed and
        only an end-to-end assertion catches the second.
      */
      ...(mcpServers === undefined || mcpServers === null ? {} : { mcpServers }),
      /*
        **The caller's argv escape hatch**, as the SDK's `extraArgs` record: a flag name without
        `--`, mapped to its value, or to `null` for a flag that takes none. The Rust side builds it
        from `args.cliArgs` (`claude_host/cli_args.rs`) and sends `null` when there is none, so
        `null` is "nothing to add" here exactly as it is for `mcpServers` — the same layer that
        once dropped that field.
      */
      /*
        **`--replay-user-messages`, always (#1443).** The CLI then echoes each user message it
        reads, with `isReplay: true` and our uuid, at the moment it reads it. That is the only
        signal of where a message sent into a running turn (a *steer*) actually landed: measured on
        claude 2.1.280, the echo arrives at the next tool-call gap, between the tool calls the steer
        fell between. The SDK fixes `extraArgs` for the life of the query, so it cannot be switched
        on per message; the Rust driver drops every replay that is not a steer.
      */
      extraArgs: { ...(extraArgs ?? {}), [REPLAY_USER_MESSAGES]: null },
      /*
        **Plugin skills, as a local plugin, and nothing else from it.** The daemon wrote this
        directory: `.claude-plugin/plugin.json` and `skills/`, each `SKILL.md` already held to
        descriptive front matter. Loaded beside `settingSources: []`, which governs settings files
        and not this. `skipMcpDiscovery` because the daemon owns the session's MCP roster; the
        directory holds no `.mcp.json`, and the flag makes that a rule rather than a coincidence.
      */
      ...(typeof skillsDir === "string" && skillsDir !== ""
        ? { plugins: [{ type: "local", path: skillsDir, skipMcpDiscovery: true }] }
        : {}),
      canUseTool: (toolName, input, options) => this.#onPermission(toolName, input, options),
    };
    this.lastOptions = options;
    this.#started = this.#queryFn({ prompt: this.#turns, options });

    /*
      **Await the handshake, so a bad `claude` is a refusal to start rather than a session that
      silently dies.** Found by the live test: without this, `start` answered `{ok: true}` for a
      path that does not exist, and the failure arrived later as `closed` — which the Rust side
      reports as an error *on a session*, reading as a broken conversation rather than a broken
      spawn. The binary is resolved and the control channel opened inside this call, so it is the
      earliest point the host can know the executable was real.

      The result is **returned**, not discarded: the model list lives in it, and the Rust side files
      it on the same round trip. The deleted `cadre-claude-sdk` read the list off the handshake for
      the same reason — one spawn, one answer.
    */
    const init = await this.#started.initializationResult();

    // The pump starts only once the handshake succeeded, so a refused start leaves nothing running
    // that the caller has no handle on. Deliberately not awaited: messages arrive as frames from
    // here on.
    void this.#pump();
    return init;
  }

  async #pump() {
    try {
      for await (const message of this.#started) {
        this.#emit(notification(METHOD.EVENT, { message }));
      }
      this.#emit(notification(METHOD.CLOSED, { reason: "the session ended" }));
    } catch (err) {
      /*
        A thrown iterator is reported as `closed` with the reason rather than swallowed: the Rust
        side turns it into a `session.event` the reader can see. Reporting nothing would leave a
        pane waiting for a turn that will never come.
      */
      this.#emit(notification(METHOD.CLOSED, { reason: String(err?.message ?? err) }));
    } finally {
      this.#closed = true;
      // Release anyone still holding a permission: their session is gone, so the promise can never
      // be settled by an answer. Resolving `null` is the SDK's own "no decision" (it proceeds on
      // the CLI's configured mode), which is what an unreachable approver means.
      for (const { resolve } of this.#pending.values()) resolve(null);
      this.#pending.clear();
      await this.#publishWriterExit();
    }
  }

  /**
   * The approval interception point.
   *
   * Returns a promise it does not resolve here. **The request goes out as a JSON-RPC request**, and
   * the answer comes back as a JSON-RPC *response on the same id* — which is the whole reason the
   * protocol is JSON-RPC rather than a bespoke `{op, id}` pair: the Rust side already owns a tested
   * correlator for exactly this shape (`crates/cadre-adapter/src/jsonrpc/`), including what happens
   * to a pending request when the transport ends.
   *
   * This is the same shape the TypeScript adapter had before the Rust port, and the shape the
   * evaluation's §4.6 correction is about: an async request/response keyed by a correlation id is
   * exactly what bridges over a pipe.
   */
  #onPermission(toolName, input, options) {
    // The daemon's own tools: already gated by the daemon, which asks before any call that changes
    // something. Asking here too would put two prompts in front of one call.
    if (this.#daemonToolPrefix !== undefined && typeof toolName === "string" && toolName.startsWith(this.#daemonToolPrefix)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    // A call that only reads, from a server the daemon injected: nothing to ask about. An argument
    // counts as set when present and neither `null` nor `false`, as `AutoAllow::allows` reads it.
    // Arguments that are not an object cannot be checked, so they ask: this fails closed.
    const unless = this.#autoAllowed.get(toolName);
    const checkable = input !== null && typeof input === "object" && !Array.isArray(input);
    if (unless !== undefined && checkable && !unless.some((arg) => input[arg] !== undefined && input[arg] !== null && input[arg] !== false)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    const id = `perm-${this.#nextRequestId++}`;
    return new Promise((resolve) => {
      /*
        The resolver **and the CLI's own suggestions**, held together. Storing only the resolver
        meant a `scope: "session"` answer had no rules to remember — the suggestions are the CLI's,
        they arrive with the *request*, and the answer does not carry them back. Keeping them here
        is what makes "allow, and stop asking" mean anything.
      */
      this.#pending.set(id, { resolve, suggestions: options?.suggestions });
      this.#emit(
        request(id, METHOD.PERMISSION, {
          toolUseId: options?.toolUseID,
          tool: toolName,
          input,
          // The paths that made the CLI ask, when it says. A reader deciding on a Write wants to
          // know which file, and the SDK hands it over rather than making CADRE guess from `input`.
          ...(options?.blockedPath === undefined ? {} : { blockedPath: options.blockedPath }),
          ...(options?.decisionReason === undefined ? {} : { decisionReason: options.decisionReason }),
          /*
            The CLI's own "don't ask again" suggestions, forwarded so the daemon can offer them. The
            host does not invent a rule: a remembered decision has to be the CLI's, or it will not
            match the tool it was meant to cover.
          */
          ...(options?.suggestions === undefined ? {} : { suggestions: options.suggestions }),
        }),
      );
    });
  }

  /**
   * Settle a pending approval.
   *
   * `allow` / `deny` come from CADRE's model; `scope` decides whether the decision is remembered
   * for the session; `updatedInput` carries an answered question's replacement input.
   *
   * CADRE's `ApprovalScope` is `Once | Session`, and the SDK expresses "remember this" as
   * `updatedPermissions` with a destination. The rules are the CLI's own — they arrive with the
   * *request*, held in this map — because a remembered decision has to match the tool it was meant
   * to cover, and a rule CADRE invented would not.
   *
   * **They are read from the map, not from the answer.** An earlier cut required the caller to send
   * them back, and the Rust side never did: `updatedPermissions` was therefore never produced on the
   * real path, and "remember this" silently behaved as "once". The unit test masked it by passing
   * suggestions into `answer` directly. (Raised by an independent review.)
   */
  answer(requestId, { allow, scope, message, updatedInput }) {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) {
      return { settled: false, reason: "no such pending request" };
    }
    this.#pending.delete(requestId);
    if (allow) {
      const remembered =
        scope === "session" && Array.isArray(pending.suggestions)
          ? { updatedPermissions: pending.suggestions }
          : {};
      pending.resolve({
        behavior: "allow",
        ...remembered,
        ...(updatedInput === undefined ? {} : { updatedInput }),
      });
    } else {
      pending.resolve({ behavior: "deny", message: message ?? "denied by the operator" });
    }
    return { settled: true };
  }

  /**
   * A user turn.
   *
   * **Refused once the session has ended.** Without the check the turn is pushed onto a queue
   * nobody drains — the SDK's iterator is finished — and the caller gets `{accepted: true}` for a
   * message no model will ever see. That is the worst shape a failure can take here: the composer
   * clears and the reader waits for a reply that is not coming. (Raised by an independent review.)
   *
   * **`uuid` is the Rust side's, passed through.** The CLI echoes it on the `result` of the turn this
   * message starts (`user_message_uuid`), and that is how the driver tells an interrupted turn's late
   * `result` from the next turn's (#1372). Omitted when absent, which is what the CLI saw before.
   */
  input(text, uuid, images) {
    if (this.#closed) {
      return { accepted: false, reason: "the session has ended" };
    }
    let content = text;
    if (images !== undefined) {
      try {
        content = imageContent(text, images);
      } catch (err) {
        return { accepted: false, reason: err.message };
      }
    }
    this.#turns.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      ...(typeof uuid === "string" && uuid !== "" ? { uuid } : {}),
    });
    return { accepted: true };
  }

  /**
   * `setModel` / `interrupt` / `setPermissionMode` / `setEffort`, forwarded verbatim.
   *
   * **A vendor rejection is classified, not passed through.** The CLI answers a control it does not
   * know with `{subtype: "error", error: "Unsupported control request subtype: …"}`, and the SDK
   * throws that string as a plain `Error`. Left alone it reaches the Rust side as a generic failure,
   * which is the wrong story: an older `claude` that cannot change model mid-session is a refusal
   * CADRE can name. There is no error code to read — a `control_response` with `subtype: "error"`
   * carries `{request_id, error: "<string>"}` and nothing machine-readable — so the sentence is the
   * only evidence there is. It is the vendor's: the SDK throws exactly `"Unsupported control
   * request subtype: " + subtype` for an inbound control it does not know (`sdk.mjs`), which is why
   * this is the string an SDK caller actually sees. Measured against `claude 2.1.218`.
   *
   * **The whole sentence is matched, not a substring of it.** An independent review showed that
   * `includes(marker)` also accepts an unrelated failure that merely *quotes* the marker — a
   * `model validation failed: … Unsupported control request subtype` would have been reported as a
   * build that cannot rebind, and the real diagnosis thrown away. The vendor builds this string as
   * a fixed prefix plus the subtype and nothing else, so both ends are anchored: see `SUBTYPES`.
   */
  async control(op, value) {
    try {
      switch (op) {
        case "getUsage": {
          const read = this.#started.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
          if (typeof read !== "function") return { unsupported: true, reason: "this SDK cannot read provider quota" };
          return await read.call(this.#started, { skipBehaviors: true });
        }
        case "setModel":
          await this.#started.setModel(value ?? undefined);
          return { ok: true };
        case "interrupt":
          await this.#started.interrupt();
          return { ok: true };
        case "setPermissionMode":
          await this.#started.setPermissionMode(value);
          return { ok: true };
        case "setEffort":
          /*
            The session-scoped flag layer, as `/effort` sets it: it holds for every later request and
            is never written to a settings file. `default` clears it, which hands the level back to
            the model's own default and the user's settings.
          */
          await this.#started.applyFlagSettings({ effortLevel: value === "default" ? null : value });
          return { ok: true };
        case "cancelAsyncMessage":
          /*
            Withdraw a message sent into a running turn (a steer, #1443) that the CLI has not read
            yet. `cancelled: false` means it was already read — measured on claude 2.1.280: `true`
            before the replay echo, and the message never reaches the model; `false` after it.
          */
          return { ok: true, cancelled: (await this.#started.cancelAsyncMessage(value)) === true };
        default:
          /*
            **An unknown op is a refusal too**, and it is the other half of the same distinction:
            this host does not know the control at all, so nothing was sent.
          */
          return { ok: false, unsupported: true, reason: `unsupported control: ${op}` };
      }
    } catch (err) {
      const message = String(err?.message ?? err);
      // Exact equality with the sentence for *this* subtype, not a pattern: a longer message that
      // merely starts with it is some other failure that quoted the marker, and reporting that as
      // "this build cannot" would discard the real diagnosis. See `SUBTYPES`.
      const subtype = SUBTYPES[op];
      if (subtype !== undefined && message === unsupportedFor(subtype)) {
        return { ok: false, unsupported: true, reason: message };
      }
      throw err;
    }
  }

  /** The model list, for the standalone harvest. Does not need a turn. */
  async models() {
    const list = await this.#started.supportedModels();
    return Array.isArray(list) ? list : [];
  }

  async #publishWriterExit() {
    // Called only after iteration ended or return() completed: no new managed writer can launch.
    this.#exitPublication ??= this.#writers.observed().then((observed) => {
      if (observed) this.#emit(notification("writer_exit", { observed: true }));
    });
    await this.#exitPublication;
  }

  async close() {
    if (this.#closed) {
      await this.#publishWriterExit();
      return;
    }
    this.#closed = true;
    this.#turns.end();
    try {
      await this.#started?.return?.(undefined);
    } catch {
      // A query already finished has nothing to return; the caller asked to close either way.
    }
    await this.#publishWriterExit();
  }
}
