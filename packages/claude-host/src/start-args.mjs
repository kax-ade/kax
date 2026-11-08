/**
 * The `start` frame's params, as `Session#start` takes them.
 *
 * Field by field rather than the whole object, so a key the Rust side adds reaches the session only
 * once somebody decides it should. That choice has a cost, paid twice: `mcpServers` and then
 * `autoAllowedTools` were each dropped here, one layer below the code that produced them, while the
 * tests on either side stayed green. So this is its own module, and `test/start-args.test.mjs` runs
 * it over every key listed in `test/fixtures/start-frame-keys.json` -- the list a Rust test in
 * `crates/cadre-adapter/src/claude_host/adapter.rs` holds equal to the frame `start_frame` builds.
 */
export function startArgs(params) {
  return {
    executable: params.executable,
    cwd: params.cwd,
    env: params.env,
    model: params.model,
    permissionMode: params.permissionMode,
    persistSession: params.persistSession,
    resume: params.resume,
    forkSession: params.forkSession,
    resumeSessionAt: params.resumeSessionAt,
    // CADRE's own id for the conversation, so the transcript is `<sessionId>.jsonl` (#1476).
    sessionId: params.sessionId,
    settings: params.settings,
    /*
      **Forwarded, and the omission cost a whole fix.** The Rust side merges the ambient and
      session MCP layers and puts the result here; this line was missing, so the value was
      dropped one layer below the code that produced it. The Rust fix looked complete because
      its test exercised the merge *helper* — which was correct — while the forwarding path
      was not. An end-to-end assertion is the only thing that catches the second half.
    */
    mcpServers: params.mcpServers,
    // Forwarded for the same reason, and pinned by the same kind of test: `host.test.mjs`
    // reads it back off the argv of the process the SDK spawned.
    extraArgs: params.extraArgs,
    // The MCP server whose calls CADRE's daemon gates itself; see `Session#onPermission`.
    daemonToolServer: params.daemonToolServer,
    // The calls of a server the daemon injected that only read; see `Session#onPermission`.
    autoAllowedTools: params.autoAllowedTools,
    // Plugin skills, a directory the daemon wrote; see `Session#start`.
    skillsDir: params.skillsDir,
  };
}
