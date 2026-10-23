import { describe, expect, it } from "vitest";
import {
  BindingChangedData, MODEL_HARVEST_OUTCOMES, MODE_REFUSAL_REASONS, MachineCapability,
  MachineModel, MachineModelHarvest, MachineProvider, McpServerConfig, ModelHarvestOutcome,
  PROVIDER_AUTH_MODES, ProviderAuthMode, ProviderProfile, ProviderProfileInput, ProviderReference,
  BRANCH_ARG_KEYS, reservedBranchArg, reservedBranchArgRefusal,
  ModeRefusalReason, PERMISSION_MODES, PermissionMode, RESERVED_ARG_KEYS, RESERVED_CLI_FLAGS,
  builtinModels, permissionModeGrantsAll, permissionModeOwnerOnly, permissionModeRefusal, permissionModeSupported,
  SpawnArgs, TERMINAL_CAPABLE_VENDORS, advertisesMode, endpointEnv, maxTier, mcpNames, modeRefusal,
  vendorCanRequeryMcp, vendorCanSetModel,
  rebindTier, redactEndpoint, reservedCliFlag, reservedCliFlagRefusal, reservedSpawnArg,
  reservedSpawnArgRefusal, subagentRefusal, takeoverRefusal, tierExceeds, vendorCanRunMode,
  type BindingSpec,
} from "./binding.js";
import { ClientCommand } from "./commands.js";
import { DaemonEvent, EventKind, SessionSummary } from "./events.js";

const sdk: BindingSpec = { vendor: "claude", mode: "sdk" };

/**
 * The fail-closed half of {@link PermissionMode}, which is the whole security argument of the
 * field: an open enum preserves a string this build cannot honour, so the *reader* has to be the
 * thing that refuses it.
 */
describe("permissionModeGrantsAll", () => {
  it("is true for bypass and false for every other answer, including one from the future", () => {
    expect(permissionModeGrantsAll("bypass")).toBe(true);
    expect(permissionModeGrantsAll("ask")).toBe(false);
    expect(permissionModeGrantsAll("plan")).toBe(false);
    // A reviewer decides first and the rest still reach a person: not blanket permission.
    expect(permissionModeGrantsAll("auto")).toBe(false);
    // The two that matter. `undefined` is a daemon that predates the field; `"read"` is the mode
    // this enum is deliberately not shipping yet, and a reader that tested `mode !== "ask"` would
    // have taken either as blanket permission.
    expect(permissionModeGrantsAll(undefined)).toBe(false);
    expect(permissionModeGrantsAll("read")).toBe(false);
    expect(permissionModeGrantsAll("")).toBe(false);
  });
});

describe("permissionModeSupported", () => {
  it("offers CADRE's own gate everywhere and the vendor's plan mode only where it exists", () => {
    for (const vendor of ["claude", "codex", "gemini"] as const) {
      expect(permissionModeSupported(vendor, "ask")).toBe(true);
      expect(permissionModeSupported(vendor, "bypass")).toBe(true);
    }
    expect(permissionModeSupported("claude", "plan")).toBe(true);
    expect(permissionModeSupported("codex", "plan")).toBe(false);
    expect(permissionModeSupported("gemini", "plan")).toBe(false);
  });

  it("refuses a mode it cannot name, and says which of the two reasons it is", () => {
    expect(permissionModeSupported("claude", "read")).toBe(false);
    expect(permissionModeRefusal("codex", "plan")).toBe("plan.unsupported");
    expect(permissionModeRefusal("claude", "read")).toBe("mode.unknown");
    expect(permissionModeRefusal("claude", "bypass")).toBeUndefined();
  });

  it("names the four modes that ship, so adding one is a deliberate edit here too", () => {
    expect([...PERMISSION_MODES]).toEqual(["ask", "auto", "bypass", "plan"]);
  });

  it("offers Approve for me where the vendor has a reviewer, and only the owner may choose it", () => {
    expect(permissionModeSupported("claude", "auto")).toBe(true);
    expect(permissionModeSupported("codex", "auto")).toBe(true);
    expect(permissionModeSupported("gemini", "auto")).toBe(false);
    expect(permissionModeRefusal("gemini", "auto")).toBe("auto.unsupported");
    expect(permissionModeOwnerOnly("auto")).toBe(true);
    expect(permissionModeOwnerOnly("bypass")).toBe(true);
    expect(permissionModeOwnerOnly("ask")).toBe(false);
    expect(permissionModeOwnerOnly("plan")).toBe(false);
    expect(permissionModeOwnerOnly(undefined)).toBe(false);
  });

  it("carries an unknown mode through the wire rather than rejecting the frame", () => {
    // The compatibility half: a summary from a newer daemon must parse, so the client can say "a
    // mode this build does not know" instead of drawing a gated session over an ungated one.
    expect(PermissionMode.parse("read")).toBe("read");
    expect(() => PermissionMode.parse("")).toThrow();
  });
});

describe("rebindTier", () => {
  it("is null when nothing changes, so a no-op rebind is not an error", () => {
    expect(rebindTier(sdk, {}, true)).toBeNull();
    expect(rebindTier({ ...sdk, model: "a" }, { model: "a", mode: "sdk" }, true)).toBeNull();
  });

  it("charges T0 for a model change only when the agent can do it in place", () => {
    expect(rebindTier(sdk, { model: "opus" }, true)).toBe("T0");
    // The portability ledger's "T0 may degrade to T1": no in-place mechanism means a restart, and
    // reporting T0 there would be exactly the silent toggle §4.2 forbids.
    expect(rebindTier(sdk, { model: "opus" }, false)).toBe("T1");
  });

  /*
    T0 and never T1, which is the one tier rule in this file that does not depend on an adapter
    capability: `ask`/`bypass` change what CADRE's own gate does with the next request and ask the
    vendor nothing, and `plan` is a control request on the live session. `canSetModelInPlace: false`
    is passed on purpose — a daemon with no in-place *model* switch still changes this in place.
  */
  it("charges T0 for a permission-mode change, whatever the adapter can do in place", () => {
    expect(rebindTier(sdk, { permissionMode: "bypass" }, true)).toBe("T0");
    expect(rebindTier(sdk, { permissionMode: "bypass" }, false)).toBe("T0");
    expect(rebindTier({ ...sdk, permissionMode: "bypass" }, { permissionMode: "bypass" }, true))
      .toBeNull();
    // And it does not mask a restart the same target also asks for.
    expect(rebindTier(sdk, { permissionMode: "bypass", mode: "pty" }, true)).toBe("T1");
  });

  it("charges T1 for mode, endpoint and MCP-set changes", () => {
    expect(rebindTier(sdk, { mode: "pty" }, true)).toBe("T1");
    expect(rebindTier(sdk, { endpoint: "https://proxy.test" }, true)).toBe("T1");
    expect(rebindTier(sdk, { mcpServers: { fs: { command: "mcp-fs" } } }, true)).toBe("T1");
  });

  it("compares MCP configs when it has them, not just the names", () => {
    // A server whose command or credential was rewritten under the same name needs the restart just
    // as much as a renamed one; name comparison alone would call it unchanged and run nothing.
    const withMcp: BindingSpec = { ...sdk, mcp: ["a", "b"] };
    const servers = { a: { command: "a" }, b: { command: "b" } };
    expect(rebindTier(withMcp, { mcpServers: { b: { command: "b" }, a: { command: "a" } } }, true, servers)).toBeNull();
    expect(rebindTier(withMcp, { mcpServers: { a: { command: "a" }, b: { command: "b2" } } }, true, servers)).toBe("T1");
    expect(rebindTier(withMcp, { mcpServers: { a: { command: "a" } } }, true, servers)).toBe("T1");
  });

  it("assumes changed when it has only names to go on, rather than assuming equal", () => {
    // The expensive answer is the safe one for a rule about not restarting silently: the caller is
    // asked to accept a restart it may not need, instead of one being performed it did not accept.
    const withMcp: BindingSpec = { ...sdk, mcp: ["a"] };
    expect(rebindTier(withMcp, { mcpServers: { a: { command: "a" } } }, true)).toBe("T1");
    // An empty target against an empty binding really is unchanged.
    expect(rebindTier(sdk, { mcpServers: {} }, true)).toBeNull();
  });

  it("charges T2 for a vendor change", () => {
    expect(rebindTier(sdk, { vendor: "codex" }, true)).toBe("T2");
  });

  it("takes the most expensive tier when several fields change at once", () => {
    expect(rebindTier(sdk, { model: "opus", mode: "pty" }, true)).toBe("T1");
    expect(rebindTier(sdk, { model: "opus", vendor: "codex" }, true)).toBe("T2");
  });

  /*
    The tier of a target that changes nothing and still kills a process. Every other rule here
    prices a *difference*; this one prices the act, which is why a restart cannot be reached by
    sending the binding back to itself — that is the `null` on the first line.
  */
  it("charges T1 for an explicit restart, and only for an explicit one", () => {
    expect(rebindTier(sdk, { mode: sdk.mode, model: sdk.model }, true)).toBeNull();
    expect(rebindTier(sdk, { restart: true }, true)).toBe("T1");
    // `false` is indistinguishable from absent: the other fields decide the tier on their own.
    expect(rebindTier(sdk, { restart: false }, true)).toBeNull();
    // And it does not hide a costlier change that rides along with it.
    expect(rebindTier(sdk, { restart: true, vendor: "codex" }, true)).toBe("T2");
  });
});

describe("tier ordering", () => {
  it("orders the tiers by cost", () => {
    expect(tierExceeds("T1", "T0")).toBe(true);
    expect(tierExceeds("T0", "T1")).toBe(false);
    expect(tierExceeds("T0", "T0")).toBe(false);
    expect(tierExceeds("T3", "T2")).toBe(true);
    expect(maxTier("T0", "T2")).toBe("T2");
    expect(maxTier("T3", "T1")).toBe("T3");
  });
});

describe("mcpNames", () => {
  it("sorts names so a binding's MCP identity is order-independent", () => {
    expect(mcpNames({ z: { command: "z" }, a: { command: "a" } })).toEqual(["a", "z"]);
    expect(mcpNames(undefined)).toBeUndefined();
  });
});

describe("endpointEnv", () => {
  it("names the variable each vendor actually reads", () => {
    expect(endpointEnv("claude", "https://p.test")).toEqual({ ANTHROPIC_BASE_URL: "https://p.test" });
    expect(endpointEnv("codex", "https://p.test")).toEqual({ OPENAI_BASE_URL: "https://p.test" });
    expect(endpointEnv("gemini", "https://p.test"))
      .toEqual({ GOOGLE_GEMINI_BASE_URL: "https://p.test" });
  });
});

describe("redactEndpoint", () => {
  it("strips userinfo and query, which is where a URL keeps its secrets", () => {
    expect(redactEndpoint("https://key:s3cret@proxy.test/v1?token=abc#frag")).toBe("https://proxy.test/v1");
    expect(redactEndpoint("https://user@proxy.test/v1")).toBe("https://proxy.test/v1");
    expect(redactEndpoint("https://proxy.test:8443/v1")).toBe("https://proxy.test:8443/v1");
  });

  it("takes userinfo to the last @, since a password may contain one", () => {
    expect(redactEndpoint("https://user:p@ss@proxy.test/v1")).toBe("https://proxy.test/v1");
  });

  it("leaves a value it cannot parse alone rather than describing something else", () => {
    expect(redactEndpoint("not-a-url")).toBe("not-a-url");
  });
});

describe("SpawnArgs", () => {
  it("types the binding keys and passes everything else through", () => {
    const parsed = SpawnArgs.parse({
      adapterId: "claude",
      model: "opus",
      env: { ANTHROPIC_BASE_URL: "https://p.test" },
      mcpServers: { fs: { command: "mcp-fs", args: ["--root", "/x"] } },
      endpoint: "https://p.test",
      resume: "abc",
      forkSession: true,
    });
    expect(parsed.model).toBe("opus");
    expect(parsed.env).toEqual({ ANTHROPIC_BASE_URL: "https://p.test" });
    expect(parsed.resume).toBe("abc");
    expect(parsed.forkSession).toBe(true);
  });

  it("rejects an env whose values are not strings", () => {
    expect(SpawnArgs.safeParse({ env: { PORT: 8080 } }).success).toBe(false);
  });

  it("accepts the stdio and network MCP shapes and rejects a nonsense one", () => {
    expect(McpServerConfig.safeParse({ command: "mcp-fs" }).success).toBe(true);
    expect(McpServerConfig.safeParse({ type: "http", url: "https://m.test" }).success).toBe(true);
    expect(McpServerConfig.safeParse({ type: "http" }).success).toBe(false);
  });
});

describe("session.rebind", () => {
  it("defaults to the cheapest tier and to not interrupting", () => {
    const parsed = ClientCommand.parse({ type: "session.rebind", sessionId: "s", to: { mode: "pty" } });
    expect(parsed).toMatchObject({ acceptTier: "T0", interrupt: false });
  });

  it("carries an explicit tier acceptance", () => {
    const parsed = ClientCommand.parse({
      type: "session.rebind", sessionId: "s", to: { mode: "pty" }, acceptTier: "T1", interrupt: true,
    });
    expect(parsed).toMatchObject({ acceptTier: "T1", interrupt: true });
  });

  it("parses session.setModel", () => {
    expect(ClientCommand.parse({ type: "session.setModel", sessionId: "s", model: "opus" })).toEqual({
      type: "session.setModel", sessionId: "s", model: "opus",
    });
  });
});

describe("binding_changed", () => {
  it("is a normalized event kind, so a rebind survives archival and replay", () => {
    expect(EventKind.safeParse("binding_changed").success).toBe(true);
  });

  it("records the tier, both bindings and whether the process restarted", () => {
    const data = BindingChangedData.parse({
      conversationId: "c-1",
      tier: "T1",
      from: { vendor: "claude", mode: "sdk" },
      to: { vendor: "claude", mode: "pty" },
      restarted: true,
    });
    expect(data.restarted).toBe(true);
    expect(data.lost).toEqual([]);
  });

  it("carries who asked for it, so the line in the transcript can name them", () => {
    const data = BindingChangedData.parse({
      conversationId: "c-1",
      tier: "T0",
      from: { vendor: "claude", mode: "sdk", model: "sonnet" },
      to: { vendor: "claude", mode: "sdk", model: "opus" },
      restarted: false,
      by: { userId: "u-1", name: "Ada" },
    });
    expect(data.by).toEqual({ userId: "u-1", name: "Ada" });
  });

  /**
   * The archive is the reason this is optional rather than required. `binding_changed` survives
   * archival and replay-on-attach, so every rebind written before this field existed is still on
   * disk without it — and a required `by` would make those archives unparseable, which is a far
   * worse outcome than a line that does not name anybody. Absent means **unattributed**, which is
   * also the honest answer for a rebind nobody's connection asked for (a `direct` context, a socket
   * that never sent `client.hello`).
   */
  it("parses a rebind that names nobody, which is every archive written before `by` existed", () => {
    const data = BindingChangedData.parse({
      conversationId: "c-1",
      tier: "T1",
      from: { vendor: "claude", mode: "sdk" },
      to: { vendor: "claude", mode: "pty" },
      restarted: true,
    });
    expect(data.by).toBeUndefined();
  });

  /** Half an actor is not an actor: a name with no id, or an id with no name, must not parse. */
  it("refuses a half-built actor", () => {
    const base = {
      conversationId: "c-1",
      tier: "T0",
      from: { vendor: "claude", mode: "sdk" },
      to: { vendor: "claude", mode: "sdk" },
      restarted: false,
    };
    expect(BindingChangedData.safeParse({ ...base, by: { userId: "u-1" } }).success).toBe(false);
    expect(BindingChangedData.safeParse({ ...base, by: { name: "Ada" } }).success).toBe(false);
  });
});

describe("SessionSummary", () => {
  it("carries the conversation and its live binding, and tolerates a daemon that omits them", () => {
    const base = {
      sessionId: "s", machineId: "m", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-01-01T00:00:00.000Z", lastSeq: -1,
    };
    expect(SessionSummary.parse(base).conversationId).toBeUndefined();
    expect(SessionSummary.parse(base).mode).toBeUndefined();
    const full = SessionSummary.parse({ ...base, conversationId: "c-1", mode: "pty", model: "opus", endpoint: "https://p.test" });
    expect(full).toMatchObject({ conversationId: "c-1", mode: "pty", model: "opus", endpoint: "https://p.test" });
  });
});

describe("reservedCliFlag", () => {
  it("names the identity flags claude actually has, including the one a hand-written list missed", () => {
    // Every entry checked against `claude --help` (2.1.218) rather than remembered. `--from-pr` is
    // the one the CLI-side list never had, and a PTY probe showed why it matters: with a pinned
    // `--session-id` also on the command line it ignored the pin and opened the Resume picker.
    //
    // `--settings` / `--setting-sources` are the two that are *not* about identity: a `pty` binding
    // installs its `PreToolUse` approval hook through `--settings`, so a caller-supplied one would
    // be a second `--settings` competing with the gate. Neither has a short form in 2.1.218
    // (checked: `claude --help` lists `--settings <file-or-json>` and
    // `--setting-sources <sources>` only), which is why nothing is added to VALUE_ATTACHING_SHORTS.
    // `--bare` is the third that is not about identity, and it is the one the help text will not
    // settle: "Minimal mode: skip hooks, LSP, plugin sync…" sits a few lines above "`--settings`
    // … settings still apply". Measured instead, two runs identical but for the flag, with a
    // PreToolUse command hook supplied through `--settings` and a prompt that uses a tool:
    // without it the hook fired 5 times, with it the hook never fired and the tool ran anyway.
    expect([...RESERVED_CLI_FLAGS.claude].sort()).toEqual(
      [
        "--", "--bare", "--continue", "--fork-session", "--from-pr", "--permission-prompt-tool",
        "--resume", "--safe-mode", "--session-id", "--setting-sources", "--settings", "-c", "-r",
      ],
    );
  });

  /**
   * `--bare` suppresses hooks, and CADRE's approval gate *is* a hook, so an unreserved `--bare`
   * is a second route to the ungated session `--settings` and `--` are reserved against.
   */
  it("refuses --bare, which silently disables the approval gate", () => {
    expect(reservedCliFlag("claude", { cliArgs: ["--bare"] })).toBe("--bare");
    // Not only in first position — the scan is over every token, not the head.
    expect(reservedCliFlag("claude", { cliArgs: ["--verbose", "--bare"] })).toBe("--bare");
    // Long-form only in 2.1.218, so there is no attached-value or cluster spelling to cover,
    // and codex must not inherit a claude flag.
    expect(reservedCliFlag("codex", { cliArgs: ["--bare"] })).toBeUndefined();
  });

  /** #893: the SDK path's gate is `--permission-prompt-tool stdio`; `cliArgs` may not rename it. */
  it("refuses --permission-prompt-tool, which names the SDK path's approval gate", () => {
    expect(reservedCliFlag("claude", { cliArgs: ["--permission-prompt-tool", "mcp__x__allow"] })).toBe(
      "--permission-prompt-tool",
    );
    expect(reservedCliFlag("claude", { cliArgs: ["--permission-prompt-tool=mcp__x__allow"] })).toBe(
      "--permission-prompt-tool",
    );
    expect(reservedCliFlag("codex", { cliArgs: ["--permission-prompt-tool"] })).toBeUndefined();
  });

  /** #893: a gate flag is refused for the gate's reason, not with the resume remedy. */
  it("refuses a gate flag for the approval gate's reason", () => {
    for (const flag of ["--permission-prompt-tool", "--safe-mode", "--bare", "--settings"]) {
      const refusal = reservedCliFlagRefusal(flag, "claude");
      expect(refusal).toContain("approval");
      expect(refusal).not.toContain("args.resume");
    }
    expect(reservedCliFlagRefusal("--resume", "claude")).toContain("args.resume");
    expect(reservedCliFlag("claude", { cliArgs: ["--safe-mode"] })).toBe("--safe-mode");
  });

  /** The approval hook cannot be replaced through the raw argv escape hatch. */
  it("refuses a caller-supplied --settings, which would displace the approval hook", () => {
    expect(reservedCliFlag("claude", { cliArgs: ["--settings", "/tmp/mine.json"] })).toBe("--settings");
    expect(reservedCliFlag("claude", { cliArgs: ["--settings={}"] })).toBe("--settings");
    expect(reservedCliFlag("claude", { cliArgs: ["--setting-sources", "user"] })).toBe("--setting-sources");
    /*
      `--` is the one that makes "append CADRE's --settings last" insufficient on its own, and it was
      measured before it was believed: `claude -- --version` printed no version and started a
      session, so everything after `--` is prompt text. `cliArgs: ["--"]` would therefore feed
      CADRE's own `--settings <json>` to the model as words and leave the session ungated, looking
      entirely normal while it did so.
    */
    expect(reservedCliFlag("claude", { cliArgs: ["--"] })).toBe("--");
    expect(reservedCliFlag("claude", { cliArgs: ["--verbose", "--", "hello"] })).toBe("--");
    // Codex has no hook mechanism and no adapter feeding it `cliArgs`, so nothing is reserved there.
    expect(reservedCliFlag("codex", { cliArgs: ["--settings", "x"] })).toBeUndefined();
    expect(reservedCliFlag("codex", { cliArgs: ["--"] })).toBeUndefined();
  });

  it("finds a reserved flag wherever it sits, and treats `--flag=value` as the flag", () => {
    expect(reservedCliFlag("claude", { cliArgs: ["--resume", "x"] })).toBe("--resume");
    expect(reservedCliFlag("claude", { cliArgs: ["--verbose", "--from-pr", "7"] })).toBe("--from-pr");
    expect(reservedCliFlag("claude", { cliArgs: ["--resume=abc"] })).toBe("--resume");
    expect(reservedCliFlag("claude", { cliArgs: ["-r"] })).toBe("-r");
  });

  it("sees a short flag with its value attached, which whole-token matching let straight through", () => {
    // Measured, not assumed: `claude --session-id <uuid> -r<uuid>` refused to start with
    // "--session-id can only be used with --continue or --resume if --fork-session is also
    // specified" — so `-r<value>` really is `--resume <value>`, and the token equals neither `-r`
    // nor `-r=…`. On a T1 rebind the daemon passes `--resume <nativeId>` and *no* `--session-id`,
    // so there is no error to save anyone: the smuggled one is last and simply wins.
    expect(reservedCliFlag("claude", { cliArgs: ["-r99999999-2222-4333-8444-555555555555"] })).toBe("-r");
  });

  it("sees a short flag inside a cluster, and stops where the cluster stops being flags", () => {
    // `-pc` produced the same refusal from the real CLI, so shorts do cluster.
    expect(reservedCliFlag("claude", { cliArgs: ["-pc"] })).toBe("-c");
    expect(reservedCliFlag("claude", { cliArgs: ["-hvpc"] })).toBe("-c");
    // ...and `-dc` / `-wcr` both started normally, so a value-taking short swallows the rest of its
    // token. Scanning past one would refuse `--worktree cache` for containing a `c`.
    expect(reservedCliFlag("claude", { cliArgs: ["-dc"] })).toBeUndefined();
    expect(reservedCliFlag("claude", { cliArgs: ["-wcache"] })).toBeUndefined();
    expect(reservedCliFlag("claude", { cliArgs: ["-ncritical-run"] })).toBeUndefined();
    // A bare value that happens to start with a letter is not a cluster at all.
    expect(reservedCliFlag("claude", { cliArgs: ["--add-dir", "create"] })).toBeUndefined();
  });

  it("passes everything else through, because cliArgs is still the escape hatch", () => {
    expect(reservedCliFlag("claude", { cliArgs: ["--verbose", "--add-dir", "/x"] })).toBeUndefined();
    expect(reservedCliFlag("claude", {})).toBeUndefined();
    expect(reservedCliFlag("claude", undefined)).toBeUndefined();
    // Not an array of strings: nothing to scan, and this must not throw on a hostile record.
    expect(reservedCliFlag("claude", { cliArgs: "--resume" })).toBeUndefined();
    expect(reservedCliFlag("claude", { cliArgs: [1, null] })).toBeUndefined();
  });

  it("is per vendor: codex's `-c` is --config, and codex names no identity flag at all", () => {
    // The reason this is not one flat set. codex (0.147.0) resumes and forks through *subcommands*
    // (`codex resume`, `codex fork`), and its interactive flag list carries no identity flag — so
    // reserving bare words there would refuse a legal prompt to guard a path no adapter uses.
    expect(RESERVED_CLI_FLAGS.codex).toEqual([]);
    expect(reservedCliFlag("codex", { cliArgs: ["-c", "model=o3"] })).toBeUndefined();
    expect(reservedCliFlag("codex", { cliArgs: ["--resume", "x"] })).toBeUndefined();
  });

  it("explains the refusal by naming the modelled door instead of only closing this one", () => {
    const claude = reservedCliFlagRefusal("--resume", "claude");
    expect(claude).toContain("--resume is reserved by the daemon");
    expect(claude).toContain("args.resume");
    expect(claude).toContain("conversationId");
    expect(reservedCliFlagRefusal("--resume", "codex")).toContain("args.resumeThreadId");
  });
});

describe("reservedSpawnArg", () => {
  it("refuses persistSession: false, the escape hatch reservedCliFlag structurally cannot see", () => {
    // `cliArgs` is an argv array; this is a structured SDK option key that `claude/adapter.ts`
    // spreads straight into the SDK's own intake. The flag scanner looks at the wrong field by
    // construction, which is why this is a sibling check and not another RESERVED_CLI_FLAGS row.
    expect(reservedCliFlag("claude", { persistSession: false })).toBeUndefined();
    expect(reservedSpawnArg("claude", { persistSession: false })).toBe("persistSession");
    expect(RESERVED_ARG_KEYS.claude).toEqual(["persistSession"]);
  });

  it("judges the value, not the key: the SDK's own default stays legal", () => {
    // Refusing the key outright would refuse callers asking for exactly what they would get anyway.
    expect(reservedSpawnArg("claude", { persistSession: true })).toBeUndefined();
    expect(reservedSpawnArg("claude", {})).toBeUndefined();
    expect(reservedSpawnArg("claude", undefined)).toBeUndefined();
    // Only `false` — a truthy-but-odd value is not the documented off switch and is left to the SDK.
    expect(reservedSpawnArg("claude", { persistSession: 0 })).toBeUndefined();
    expect(reservedSpawnArg("claude", { persistSession: "false" })).toBeUndefined();
  });

  it("reads own properties only, so a prototype key is not treated as something the caller set", () => {
    const inherited = Object.create({ persistSession: false }) as Record<string, unknown>;
    expect(reservedSpawnArg("claude", inherited)).toBeUndefined();
  });

  it("reserves the internal probe persistence toggle for codex", () => {
    expect(RESERVED_ARG_KEYS.codex).toEqual(["persistSession"]);
    expect(reservedSpawnArg("codex", { persistSession: false })).toBe("persistSession");
    expect(reservedSpawnArg("codex", { persistSession: true })).toBeUndefined();
  });

  it("explains that the refusal is about durability, not about the flag being unknown", () => {
    const message = reservedSpawnArgRefusal("persistSession", "claude");
    expect(message).toContain("args.persistSession is reserved by the daemon");
    // Both layers named, because the loss is invisible at spawn and only shows up much later.
    expect(message).toContain("vault");
    expect(message).toContain("rebind");
  });
});

describe("MachineCapability", () => {
  it("carries the mode a Vendor[] cannot express", () => {
    expect(MachineCapability.parse({ vendor: "claude", mode: "pty" })).toEqual({ vendor: "claude", mode: "pty" });
    expect(MachineCapability.safeParse({ vendor: "claude" }).success).toBe(false);
    expect(MachineCapability.safeParse({ vendor: "claude", mode: "tui" }).success).toBe(false);
  });

  it("distinguishes 'not advertised' from 'none', which is the whole compatibility contract", () => {
    // An older daemon sends nothing, and a client must not read that as "this machine can run
    // nothing" — it has to fall back to whatever it assumed before the field existed.
    expect(advertisesMode(undefined, "claude", "pty")).toBe(false);
    expect(advertisesMode([], "claude", "pty")).toBe(false);
    expect(advertisesMode([{ vendor: "claude", mode: "sdk" }], "claude", "pty")).toBe(false);
    expect(advertisesMode([{ vendor: "claude", mode: "pty" }], "claude", "pty")).toBe(true);
    // Vendor and mode both have to match: a codex sdk adapter says nothing about a claude terminal.
    expect(advertisesMode([{ vendor: "codex", mode: "pty" }], "claude", "pty")).toBe(false);
  });
});

describe("session.spawn correlation", () => {
  it("accepts a requestId and stays valid without one", () => {
    const base = { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} };
    const withId = ClientCommand.parse({ ...base, requestId: "req-1" });
    expect(withId).toMatchObject({ type: "session.spawn", requestId: "req-1" });
    expect(ClientCommand.parse(base)).not.toHaveProperty("requestId");
  });
});

/**
 * The per-vendor terminal boundary, and the refusal that has to state it.
 *
 * §7 of the session-liveness design lists "Codex has no PTY adapter, so a Codex session cannot be
 * awakened into a terminal" as a real per-vendor difference that "must be reported, not hidden". It
 * was reported as `mode pty has no adapter on this daemon` - which names the daemon, and so tells a
 * reader to retry, restart, or try another machine. Every one of those gets the same answer.
 */
describe("which vendors can run in a terminal", () => {
  it("keeps the fact in one place, so no surface can promise what the daemon refuses", () => {
    // **D9: `pty` is gated out for Preview and the code is retained.** It holds the buggiest
    // logic in the tree — the paste-vs-submit timing heuristic and the fail-open approval hook —
    // so the support surface shrinks here rather than through a one-way deletion of `pty/`.
    expect(vendorCanRunMode("claude", "pty")).toBe(false);
    expect(vendorCanRunMode("codex", "pty")).toBe(false);
    expect(TERMINAL_CAPABLE_VENDORS).toEqual([]);
    expect(vendorCanRunMode("codex", "sdk")).toBe(true);
    expect(vendorCanRunMode("claude", "acp")).toBe(false);
  });

  /**
   * The other product-half table, and the one a model picker reads. Asserted here rather than left to
   * the client, because getting it wrong is not a dead control: `session.setModel` accepts `T0`, so a
   * vendor that needs `T1` is refused - and a UI that offered the switch anyway would put the daemon's
   * refusal in the tab the reader has just left.
   */
  it("changes model in place for claude only, because that is where can_set_model is registered", () => {
    // `crates/cadred/src/adapters.rs` registers claude with `can_set_model: true` and both others
    // with `false`. Codex runs in `sdk` exactly as claude does and still cannot: its app-server
    // protocol has no equivalent of claude's `set_model` control request, which is why this is a
    // table of its own rather than a reading of `VENDOR_MODES`.
    expect(vendorCanSetModel("claude")).toBe(true);
    expect(vendorCanSetModel("codex")).toBe(false);
    expect(vendorCanSetModel("gemini")).toBe(false);
    // A summary with no vendor is a session this build cannot reason about, and an in-place switch
    // for it would be a guess about a process it cannot name.
    expect(vendorCanSetModel(undefined)).toBe(false);
  });

  it("re-queries an MCP roster for codex only, because claude reports one once and never again", () => {
    // Codex's driver already calls `mcpServerStatus/list` when a server finishes starting, so
    // asking again costs a request. Claude's roster arrives once, on the `init` frame. The SDK does
    // have a re-query (`mcpServerStatus()`, `subtype: "mcp_status"`), but CADRE's host does not relay
    // it — see `VENDOR_REQUERIES_MCP` — so today the only way to learn anything new there is to start
    // the process again, which is `restart` and costs T1.
    expect(vendorCanRequeryMcp("codex")).toBe(true);
    expect(vendorCanRequeryMcp("claude")).toBe(false);
    expect(vendorCanRequeryMcp("gemini")).toBe(false);
    expect(vendorCanRequeryMcp(undefined)).toBe(false);
  });

  it("runs gemini in acp mode and nothing else, because that is the only driver it has", () => {
    // D11's first ACP batch. `sdk` would mean the vendor's own Agent SDK as a subprocess, which
    // CADRE does not drive for Gemini, and `pty` is gated for everyone.
    expect(vendorCanRunMode("gemini", "acp")).toBe(true);
    expect(vendorCanRunMode("gemini", "sdk")).toBe(false);
    expect(vendorCanRunMode("gemini", "pty")).toBe(false);
  });

  it("says a codex terminal is CADRE's boundary, and names what it can be instead", () => {
    const refusal = modeRefusal("codex", "pty", ["sdk"]);
    expect(refusal.reason).toBe("vendor-has-no-adapter");
    expect(refusal.message).toMatch(/cannot run in a terminal/i);
    expect(refusal.message).toMatch(/chat \(sdk\) binding/);
    // The one thing it must not say: no daemon anywhere has this adapter.
    expect(refusal.message).not.toMatch(/on this daemon/);
  });

  it("says a claude terminal is gated for Preview rather than absent forever", () => {
    // The two reasons still differ; what changed is which one `pty` falls under. A gate is a
    // product decision, so "another machine may offer one" would be a lie — but so would
    // "no terminal adapter exists", since `pty/` is retained and re-enabling it is one table row.
    const refusal = modeRefusal("claude", "pty", ["sdk"]);
    expect(refusal.reason).toBe("vendor-has-no-adapter");
    expect(refusal.message).toMatch(/Preview/);
    expect(refusal.message).not.toMatch(/on this daemon/);
  });
});

/**
 * **D12: mirror take-over is unsupported for ACP-vendored sessions**, refused by name.
 *
 * The deciding argument is upstream of the protocol question. Mirror *discovery* finds sessions
 * by tailing vendor transcript files under `~/.claude/projects/**` and `~/.codex/sessions/**`; an
 * ACP agent need not write any such file, so there is typically nothing to discover and mapping
 * take-over onto `session/load` would specify a path discovery never reaches.
 */
describe("takeoverRefusal", () => {
  it("refuses an ACP vendor by name rather than failing obscurely", () => {
    const refusal = takeoverRefusal("gemini");
    expect(refusal?.reason).toBe("takeover-not-supported");
    expect(refusal?.message).toMatch(/gemini/);
    // It has to say *why*, or the reader retries on another machine — the same failure the two
    // existing reasons exist to separate.
    expect(refusal?.message).toMatch(/transcript/i);
  });

  it("says nothing about the two native vendors, whose take-over is supported", () => {
    expect(takeoverRefusal("claude")).toBeUndefined();
    expect(takeoverRefusal("codex")).toBeUndefined();
  });

  it("is an open-enum member, so an older peer degrades rather than failing to parse", () => {
    expect(MODE_REFUSAL_REASONS).toContain("takeover-not-supported");
    expect(ModeRefusalReason.parse("takeover-not-supported")).toBe("takeover-not-supported");
    expect(ModeRefusalReason.parse("invented-later")).toBe("invented-later");
  });
});

/**
 * A subagent's conversation is the agent's own. Refused for **every** vendor, unlike a take-over,
 * because the cause is not the driver but the thing itself: nothing outside the agent can send to a
 * running subagent or resume one by its own id.
 */
describe("subagentRefusal", () => {
  it("refuses by name, for a native vendor too, and says where to steer instead", () => {
    for (const vendor of ["claude", "codex"] as const) {
      const refusal = subagentRefusal(vendor);
      expect(refusal.reason).toBe("subagent-read-only");
      expect(refusal.message).toMatch(/subagent/);
      expect(refusal.message).toMatch(/parent chat/);
    }
    expect(MODE_REFUSAL_REASONS).toContain("subagent-read-only");
  });
});

describe("the built-in model floor", () => {
  it("offers a list for every vendor, so no picker is empty without a daemon harvest", () => {
    // The reason the table is local rather than server-supplied: CADRE runs with no relay at all,
    // and a desktop app that cannot name a model offline is broken in its simplest configuration.
    for (const vendor of ["claude", "codex", "gemini"] as const) {
      expect(builtinModels(vendor).length, vendor).toBeGreaterThan(0);
    }
  });

  it("labels every entry `vendor`, so no older peer meets a ModelSource it cannot parse", () => {
    // The deliberate decision: `ModelSource` is a closed `z.enum` on both sides of a wire that
    // three messages carry, so a third variant would make a newer daemon's advertisement
    // unparseable to an older client — the whole message, not one row.
    for (const model of builtinModels("claude")) {
      expect(MachineModel.parse(model).source).toBe("vendor");
    }
  });

  it("stamps the vendor it was asked for and nothing else", () => {
    expect(builtinModels("codex").every((m) => m.vendor === "codex")).toBe(true);
    expect(builtinModels("claude").some((m) => m.vendor === "codex")).toBe(false);
  });

  it("leads every vendor with `default`, which is the sentinel for sending no model at all", () => {
    // Not a vendor id: a draft whose model is `default` sends no `model` key, so this row is "let
    // the agent use whatever it is configured for" — the most common spawn there is. An earlier
    // draft gave the row to claude alone (whose `initialize` really does list it) and thereby took
    // away every codex user's ability to spawn without pinning a model. It is also the one entry
    // that is spawnable however stale the rest of the table has become.
    for (const vendor of ["claude", "codex", "gemini"] as const) {
      expect(builtinModels(vendor)[0]?.id, vendor).toBe("default");
    }
  });

  it("names no id twice within a vendor", () => {
    for (const vendor of ["claude", "codex", "gemini"] as const) {
      const ids = builtinModels(vendor).map((m) => m.id);
      expect(new Set(ids).size, vendor).toBe(ids.length);
    }
  });

  it("is wire-safe: every entry parses as a MachineModel", () => {
    // The daemon copies this onto `daemon.info.result` and `uplink.hello`; an entry that failed the
    // schema would be a message every client rejects on connect.
    for (const vendor of ["claude", "codex", "gemini"] as const) {
      for (const model of builtinModels(vendor)) expect(() => MachineModel.parse(model)).not.toThrow();
    }
  });

  it("hands out a fresh array, so a caller cannot mutate the table", () => {
    const first = builtinModels("claude");
    first.pop();
    expect(builtinModels("claude").length).toBe(first.length + 1);
  });
});

describe("MachineModelHarvest", () => {
  it("separates a harvest that ran and failed from one that never ran", () => {
    // The defect this exists for: three call sites swallowed failure, so the client rendered
    // "Nothing harvested yet" forever — a lie whenever the harvest really ran and failed.
    // Absence from the list is "never attempted"; presence with a non-`ok` outcome is a failure.
    expect(MachineModelHarvest.parse({ vendor: "codex", outcome: "timed-out" }).outcome).toBe("timed-out");
    expect(MachineModelHarvest.parse({ vendor: "claude", outcome: "ok" }).outcome).toBe("ok");
  });

  it("carries a detail a person can read, and does not require one", () => {
    expect(MachineModelHarvest.parse({ vendor: "codex", outcome: "vendor-error", detail: "boom" }).detail).toBe("boom");
    expect(MachineModelHarvest.parse({ vendor: "codex", outcome: "ok" }).detail).toBeUndefined();
  });

  it("is an open enum, so an outcome added later does not break an older peer's parse", () => {
    expect(MODEL_HARVEST_OUTCOMES).toEqual(["ok", "empty", "timed-out", "vendor-error", "unsupported"]);
    expect(ModelHarvestOutcome.parse("invented-later")).toBe("invented-later");
  });

  it("names `unsupported`, which is a property of the build rather than of the machine", () => {
    // Gemini: `agent-client-protocol` 2.0.0 dropped `availableModels`, so CADRE can never harvest
    // it. "Nothing harvested yet" promises a list that will never arrive.
    expect(MODEL_HARVEST_OUTCOMES).toContain("unsupported");
  });
});

describe("provider auth", () => {
  it("names the three ways a machine can authenticate a vendor", () => {
    // Claude's is a *list* rather than a toggle: the CLI's own OAuth login, the settings file the
    // CLI already has, or a profile CADRE owns. The other vendors use the first and the last.
    expect(PROVIDER_AUTH_MODES).toEqual(["cli", "settings-file", "profile"]);
  });

  it("is an open enum, so a mode added later does not break an older peer's parse", () => {
    expect(ProviderAuthMode.parse("invented-later")).toBe("invented-later");
  });

  it("never carries a token on the read shape, only whether one is stored", () => {
    // The whole point: a profile's secret is written once and never echoed. A `token` key on the
    // read shape would put it in every result frame, in a relay's logs, and in the DOM.
    const profile = ProviderProfile.parse({ id: "p1", name: "Proxy", baseUrl: "https://x", hasToken: true });
    expect(profile).not.toHaveProperty("token");
    expect(ProviderProfile.parse({ id: "p1", name: "P", hasToken: true, token: "sk-secret" })).not.toHaveProperty("token");
  });

  it("takes a token only on the write shape, where absent means keep what is stored", () => {
    expect(ProviderProfileInput.parse({ id: "p1", name: "Proxy" }).token).toBeUndefined();
    expect(ProviderProfileInput.parse({ id: "p1", name: "Proxy", token: "sk-1" }).token).toBe("sk-1");
    // An explicit empty string is how a caller *clears* one, which absence cannot express.
    expect(ProviderProfileInput.parse({ id: "p1", name: "Proxy", token: "" }).token).toBe("");
  });

  it("reports what the installed CLI already has as key/value pairs CADRE only reads", () => {
    const reference = ProviderReference.parse({
      path: "/home/u/.claude.json",
      entries: [{ key: "oauthAccount.emailAddress", value: "a@example.com" }],
    });
    expect(reference.entries[0]?.key).toBe("oauthAccount.emailAddress");
    // A file CADRE could not read is a statement too, and distinct from one with no entries.
    expect(ProviderReference.parse({ entries: [], detail: "not found" }).detail).toBe("not found");
  });

  it("describes one vendor's whole provider configuration", () => {
    const provider = MachineProvider.parse({
      vendor: "claude",
      mode: "profile",
      activeProfileId: "p1",
      profiles: [{ id: "p1", name: "Proxy", baseUrl: "https://x", hasToken: true, models: ["claude-fable-5"] }],
      reference: { path: "~/.claude.json", entries: [] },
    });
    expect(provider.profiles[0]?.models).toEqual(["claude-fable-5"]);
    // Defaults: a vendor nobody has configured is `cli` with no profiles, which is what every
    // machine looks like before anyone opens this page.
    expect(MachineProvider.parse({ vendor: "codex", mode: "cli", profiles: [] }).activeProfileId).toBeUndefined();
  });

  it("addresses its read and its write to one machine, so neither can be broadcast", () => {
    // `MultiMachineTransport` broadcasts a sessionless command that carries no `machineId`, and a
    // broadcast *write* would configure every machine in the pool with one machine's credentials.
    const read = ClientCommand.parse({ type: "machine.providers.read", machineId: "m-1", requestId: "r1" });
    expect(read.type).toBe("machine.providers.read");
    const write = ClientCommand.parse({
      type: "machine.providers.write",
      machineId: "m-1",
      vendor: "claude",
      mode: "profile",
      activeProfileId: "p1",
      profiles: [{ id: "p1", name: "Proxy", baseUrl: "https://x", token: "sk-1" }],
      requestId: "r2",
    });
    expect(write.type).toBe("machine.providers.write");
  });

  it("answers with the providers, the models and the harvest from one reading", () => {
    // One page, one read. `models` and `harvest` have to describe the same instant or a failed
    // harvest gets reported over a list that predates it.
    const result = DaemonEvent.parse({
      type: "machine.providers.result",
      requestId: "r1",
      providers: [{ vendor: "claude", mode: "cli", profiles: [] }],
      models: [{ vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor" }],
      harvest: [{ vendor: "gemini", outcome: "unsupported" }],
    });
    expect(result.type).toBe("machine.providers.result");
  });
});

describe("the branch cut keys (#1027)", () => {
  it("refuses each whatever its value, and names the door that exists", () => {
    expect(BRANCH_ARG_KEYS).toEqual(["resumeSessionAt", "forkThreadId", "forkLastTurnId"]);
    for (const key of BRANCH_ARG_KEYS) {
      for (const value of ["x", null, false]) expect(reservedBranchArg({ [key]: value })).toBe(key);
    }
    expect(reservedBranchArg({ resume: "s" })).toBeUndefined();
    expect(reservedBranchArg(Object.create({ forkThreadId: "inherited" }) as Record<string, unknown>)).toBeUndefined();
    expect(reservedBranchArgRefusal("forkThreadId")).toContain("session.branch");
  });
});
