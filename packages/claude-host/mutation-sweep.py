#!/usr/bin/env python3
"""Revert each review fix the Claude host migration received, one at a time; require a named test
to go red.

The discipline the deleted `crates/cadre-claude-sdk/mutation-sweep.py` kept, ported with the driver.
A test written after the fix it guards is a description, not a fence, until something shows it
fails without the fix. Every entry below is one recorded fix — the commit that made it is named —
applied backwards, and the one test that is supposed to notice.

    python packages/claude-host/mutation-sweep.py            # all
    python packages/claude-host/mutation-sweep.py 3 7         # a subset, by index
    python packages/claude-host/mutation-sweep.py --list      # the table, nothing run

# Why it lives here and covers both languages

The fixes are split roughly evenly between `packages/claude-host` (the Node host: frames that were
built and never sent, fields dropped between the daemon's frame and the SDK, the settings boundary)
and `crates/cadre-adapter/src/claude_host` (the driver: the gate report, the control bounds, the
roster stamp, the subagent tracker, the spawn guard). They are one feature — a bug on either side of
the pipe is the same bug to the person whose session it breaks — and several were found precisely
because one side's test covered a half the other side then dropped. One sweep keeps them in one
list. Each Node mutation runs one vitest case; each Rust one runs one `cargo test --exact` case.

# What it proves and what it does not

- **Baseline first.** Every named test must pass on the unmutated tree, or a test that is simply
  broken would "catch" every mutation.
- **A mutation is caught only by its named test failing** — not by a syntax error, a compile
  error, or a different test. A Rust mutation that does not compile, or a Node one whose test did
  not run, is reported as escaped.
- **A timeout is never a catch.** The bounded-wait tests carry an outer timeout of their own, so an
  unbounded wait makes them *fail* rather than park. A run that hangs past the sweep's budget is
  therefore inconclusive (a hang, a build, another process holding cargo's lock), and it fails the
  sweep instead of passing it. An earlier version counted a Rust timeout as caught; an independent
  review showed a concurrent build could produce that without the test ever running.
- **A pass needs a clean exit**, not just the case's tick: a run that ticks the case and exits
  non-zero is inconclusive, in the baseline and after a mutation alike.
- **The tree is only ever touched where a mutation is in flight.** Each file is read just before
  its mutation, copied to a backup directory (printed at the start, kept when anything goes wrong),
  written atomically, and restored only if it still holds what the sweep wrote. A file someone
  edited mid-run is left alone and reported. SIGTERM restores like Ctrl-C; SIGKILL cannot, which is
  what the backup is for.
- **Offline only.** No network, no real `claude`: the host tests run the real SDK against
  `test/fixtures/fake-claude.mjs`.

# Recorded fixes with no mutation here, stated rather than omitted

- `claude_host/adapter.rs` files the handshake's model list on every `start` (#1177 review): only a
  real host spawn exercises `start`, and no offline Rust test runs Node.
- `claude_host/adapter.rs` emits the #893 self-approving `cliArgs` report from `start`: the message
  is pinned (`self_approving_cli_args_are_reported`), its emission is not, for the same reason.
- `claude_host/adapter.rs` hands `start`'s session MCP names to the session, which is what lets the
  roster stamp `origin: "session"` (#1177 review). The *stamping* is fenced
  (`a_relayed_roster_says_which_servers_are_the_sessions` builds the session with names); the
  hand-off in `start` is not, for the same reason as the two above — replacing it with an empty set
  turns no offline test red. Raised by an independent review of this sweep.
- `cadred`'s registry construction order, so an injected Node resolver exists when the Claude
  adapter is built (#1177 review): a property of `daemon.rs`, outside this feature's tests.

Exit status is non-zero when any mutation escapes, any anchor is missing or ambiguous, any baseline
test is red, or any file fails to restore.
"""
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CRATES = ROOT / "crates"

HOST = "packages/claude-host/src/host.mjs"
SESSION_MJS = "packages/claude-host/src/session.mjs"
SESSION_RS = "crates/cadre-provider-claude/src/claude_host/session.rs"
ADAPTER_RS = "crates/cadre-provider-claude/src/claude_host/adapter.rs"
CLI_ARGS_RS = "crates/cadre-provider-claude/src/claude_host/cli_args.rs"
SCRIPT_RS = "crates/cadre-provider-claude/src/claude_host/script.rs"

# A Rust case that has not finished in this long is hung, not slow: these are unit tests.
RUST_TIMEOUT = 120
NODE_TIMEOUT = 180

def node(file, name):
    return ("node", file, name)

def rust(path, unix_only=False):
    return ("rust", path, unix_only)

# (name, the commit whose fix this reverts, [(file, anchor, replacement), ...], test)
MUTATIONS = [
    # ------------------------------------------------------------------ the Node host
    ("a reply is built and never sent", "20b377b3",
     [(HOST, "const reply = (id, value) => writeFrame(process.stdout, result(id, value));",
       "const reply = (id, value) => result(id, value);")],
     node("test/host.test.mjs", "forwards extraArgs onto the spawned claude's argv, a null value as a bare flag")),

    ("a refusal is built and never sent", "20b377b3",
     [(HOST, "const refuse = (id, message) => writeFrame(process.stdout, error(id, message));",
       "const refuse = (id, message) => error(id, message);")],
     node("test/host.test.mjs", "refuses an unknown method by name rather than ignoring it")),

    ("start answers before the handshake, so a bad claude reads as a live session", "20b377b3",
     [(SESSION_MJS, "const init = await this.#started.initializationResult();",
       "const init = undefined;")],
     node("test/host.test.mjs", "allows a retry after a start that failed, and refuses a second session once one is live")),

    ("host.mjs drops the MCP roster", "20b377b3",
     [(HOST, "            mcpServers: params.mcpServers,\n", "")],
     node("test/host.test.mjs", "forwards extraArgs onto the spawned claude's argv, a null value as a bare flag")),

    ("Session.start drops the MCP roster", "20b377b3",
     [(SESSION_MJS, "      ...(mcpServers === undefined || mcpServers === null ? {} : { mcpServers }),\n", "")],
     node("test/host.test.mjs", "forwards extraArgs onto the spawned claude's argv, a null value as a bare flag")),

    ("host.mjs drops extraArgs", "b5f7d94e",
     [(HOST, "            extraArgs: params.extraArgs,\n", "")],
     node("test/host.test.mjs", "forwards extraArgs onto the spawned claude's argv, a null value as a bare flag")),

    ("an answered question's replacement input is dropped", "20b377b3",
     [(HOST, "      updatedInput: value?.updatedInput,\n", "")],
     node("test/host.test.mjs", "delivers an answered question's replacement input to the CLI")),

    # The original cut read the rules off the *answer*, which the Rust side never fills in.
    ("a session-wide approval reads its rules from the answer", "20b377b3",
     [(SESSION_MJS, "Array.isArray(pending.suggestions)\n          ? { updatedPermissions: pending.suggestions }",
       "Array.isArray(arguments[1].suggestions)\n          ? { updatedPermissions: arguments[1].suggestions }")],
     node("test/session.test.mjs", "carries the scope for a session-wide allow, using the SDK's own suggestions")),

    ("a relative cwd is handed to the SDK and applied twice", "20b377b3",
     [(SESSION_MJS, "  async start({\n    executable,", "  async start({\n    cwd,\n    executable,"),
      (SESSION_MJS, "      env: childEnv(env),", "      ...(cwd === undefined ? {} : { cwd }),\n      env: childEnv(env),")],
     node("test/session.test.mjs", "does not pass cwd to the SDK, so a relative one is applied once")),

    ("input after the session ended is accepted into a dead queue", "20b377b3",
     [(SESSION_MJS, "  input(text) {\n    if (this.#closed) {", "  input(text) {\n    if (false) {")],
     node("test/session.test.mjs", "refuses a turn once the session has ended, rather than accepting it into a dead queue")),

    ("settingSources: [] is dropped, so ambient settings can relax the gate", "20b377b3",
     [(SESSION_MJS, "      settingSources: [],\n", "")],
     node("test/session.test.mjs", "passes settingSources: [] so no ambient settings file can relax the gate")),

    # The SDK's `env` replaces process.env; it does not extend it.
    ("the child's environment is substituted rather than merged", "b5f7d94e",
     [(SESSION_MJS, "return { ...process.env, CLAUDE_CODE_ENTRYPOINT: CADRE_ENTRYPOINT, ...(env ?? {}) };",
       "return { CLAUDE_CODE_ENTRYPOINT: CADRE_ENTRYPOINT, ...(env ?? {}) };")],
     node("test/host.test.mjs", "stamps the spawned claude as CADRE's over an inherited entrypoint, keeping the host's environment")),

    ("the spawned claude is not stamped as CADRE's", "b5f7d94e",
     [(SESSION_MJS, "return { ...process.env, CLAUDE_CODE_ENTRYPOINT: CADRE_ENTRYPOINT, ...(env ?? {}) };",
       "return { ...process.env, ...(env ?? {}) };")],
     node("test/session.test.mjs", "hands the SDK a whole environment stamped as CADRE's, with the caller's env laid over it")),

    ("CADRE's stamp overrides an entrypoint the caller set", "b5f7d94e",
     [(SESSION_MJS, "return { ...process.env, CLAUDE_CODE_ENTRYPOINT: CADRE_ENTRYPOINT, ...(env ?? {}) };",
       "return { ...process.env, ...(env ?? {}), CLAUDE_CODE_ENTRYPOINT: CADRE_ENTRYPOINT };")],
     node("test/host.test.mjs", "lets an entrypoint the caller set for this spawn win")),

    # ------------------------------------------------------------------ the Rust driver
    ("the gate report is never emitted", "fe2c71c3",
     [(SESSION_RS, "if let Some(report) = gate_disabled_report(message) {",
       "if let Some(report) = None::<NormalizedEvent> {")],
     rust("claude_host::session::tests::a_bypassed_gate_is_reported_on_the_event_stream")),

    ("the gate report is a denylist of asking modes", "fe2c71c3",
     [(SESSION_RS, "    if !UNGATED_PERMISSION_MODES.contains(&mode) {",
       "    if [\"default\", \"manual\", \"plan\", \"dontAsk\"].contains(&mode) {")],
     rust("claude_host::session::tests::a_mode_this_build_does_not_know_is_not_reported")),

    ("the gate report reads permissionMode off any frame", "fe2c71c3",
     # The whole `if` is neutered by emptying its body. (`if false && type || subtype` was the first
     # draft of this entry and it survived — not because the test is weak, but because `&&` binds
     # tighter than `||`, so the subtype check still filtered both frames. The sweep caught its own
     # mutation being wrong, which is the baseline-and-name discipline doing its job.)
     [(SESSION_RS, "    {\n        return None;\n    }\n    let mode = message.get(\"permissionMode\")",
       "    {\n    }\n    let mode = message.get(\"permissionMode\")")],
     rust("claude_host::session::tests::only_an_init_frame_can_report")),

    ("acceptEdits is told the gate is gone", "fe2c71c3",
     [(SESSION_RS, "fn ungated_consequence(mode: &str) -> &'static str {\n    match mode {",
       "fn ungated_consequence(mode: &str) -> &'static str {\n    match { let _ = mode; \"bypassPermissions\" } {")],
     rust("claude_host::session::tests::accept_edits_reports_a_partial_bypass")),

    ("a control round trip is unbounded", "b5f7d94e",
     [(SESSION_RS, "match tokio::time::timeout(CONTROL_TIMEOUT, self.client.request(CONTROL, params)).await {",
       "match Ok::<_, ()>(self.client.request(CONTROL, params).await) {")],
     rust("claude_host::session::tests::set_model_is_bounded_and_names_the_control")),

    ("stop waits on the courtesy close for ever", "20b377b3",
     [(SESSION_RS, "        let _ = tokio::time::timeout(\n            std::time::Duration::from_secs(2),\n            self.client.request(CLOSE, Value::Null),\n        )\n        .await;",
       "        let _ = self.client.request(CLOSE, Value::Null).await;")],
     rust("claude_host::session::tests::stop_does_not_wait_for_ever_on_a_silent_host")),

    ("the MCP roster is relayed without its origin", "20b377b3",
     [(SESSION_RS, ".push(crate::claude::support::stamp_mcp_origin(event, &mcp_names));",
       ".push({ let _ = &mcp_names; event });")],
     rust("claude_host::session::tests::a_relayed_roster_says_which_servers_are_the_sessions")),

    ("subagents are not tracked", "20b377b3",
     [(SESSION_RS, "for event in normalize_with_subagents(&mut tracker, message) {",
       "for event in { let _ = &mut tracker; normalize_claude(message) } {")],
     rust("claude_host::session::tests::a_relayed_task_started_is_a_subagent_snapshot")),

    ("an empty cwd is passed to current_dir", "b5f7d94e",
     [(ADAPTER_RS, "        if !opts.cwd.is_empty() {\n            command.current_dir(&opts.cwd);\n        }",
       "        command.current_dir(&opts.cwd);")],
     rust("claude_host::adapter::tests::an_empty_cwd_inherits_rather_than_failing_the_spawn")),

    ("a failed write to the host is not recorded", "20b377b3",
     [(ADAPTER_RS, "                        Some(format!(\"the Claude host could not be written to: {err}\"));\n                    return;",
       "                        None;\n                    let _ = err;\n                    return;")],
     rust("claude_host::adapter::tests::a_failed_write_to_the_host_is_recorded", unix_only=True)),

    ("cliArgs is mapped after the host is spawned", "b5f7d94e",
     [(ADAPTER_RS, "        let extra_args =\n            super::cli_args::extra_args_for_spawn(&opts.args).map_err(AdapterError::BadRequest)?;\n", ""),
      (ADAPTER_RS, "        let child = self.spawn_host(&opts)?;\n",
       "        let child = self.spawn_host(&opts)?;\n        let extra_args =\n            super::cli_args::extra_args_for_spawn(&opts.args).map_err(AdapterError::BadRequest)?;\n")],
     rust("claude_host::adapter::tests::an_unmappable_cli_arg_refuses_the_spawn_before_a_host_starts")),

    ("no cliArgs sends an empty extraArgs record instead of null", "b5f7d94e",
     [(ADAPTER_RS, "extra_args.map_or(serde_json::Value::Null, serde_json::Value::Object)",
       "extra_args.map_or(json!({}), serde_json::Value::Object)")],
     rust("claude_host::adapter::tests::cli_args_reach_the_start_frame_as_extra_args")),

    ("the session's MCP layer is not merged", "20b377b3",
     [(ADAPTER_RS, "    ambient_mcp::merge_session_over(ambient, session)\n",
       "    let _ = session;\n    ambient\n")],
     rust("claude_host::adapter::tests::every_session_mcp_server_reaches_the_start_frame")),

    ("an attached value does not count as taken", "b5f7d94e",
     [(CLI_ARGS_RS, "                took_value = true;\n                (key, Value::String(value.to_owned()))",
       "                (key, Value::String(value.to_owned()))")],
     rust("claude_host::cli_args::tests::a_second_value_after_an_attached_one_is_named_as_such")),

    ("an explicit host directory is not searched for the bare script", "b5f7d94e",
     [(SCRIPT_RS, "for relative in [SCRIPT_NAME, BUNDLED_RELATIVE, RELATIVE] {",
       "for relative in [BUNDLED_RELATIVE, RELATIVE] {")],
     rust("claude_host::script::tests::an_explicit_host_directory_resolves_to_its_own_script")),

    ("the resources directory is searched with the source-tree path", "b5f7d94e",
     [(SCRIPT_RS, "roots.push((bin.join(\"../Resources\"), BUNDLED_RELATIVE));",
       "roots.push((bin.join(\"../Resources\"), RELATIVE));")],
     rust("claude_host::script::tests::a_checkout_shaped_tree_under_resources_is_not_run")),

    ("a derived root is searched without the checkout marker", "20b377b3",
     [(SCRIPT_RS, "            if is_cadre_checkout(up) {", "            if true {")],
     rust("claude_host::script::tests::an_unmarked_checkout_or_cwd_is_not_searched")),
]


def run_node(file, name):
    """(status, output): status is 'passed', 'failed', 'missing' or 'timeout'."""
    try:
        r = subprocess.run(
            ["pnpm", "exec", "vitest", "run", file, "-t", re.escape(name), "--reporter=verbose"],
            cwd=HERE, capture_output=True, text=True, timeout=NODE_TIMEOUT,
            encoding="utf-8", errors="replace",
        )
    except subprocess.TimeoutExpired as e:
        return "timeout", str(e.stdout or "")
    out = r.stdout + r.stderr
    # Only the per-test line counts: a file that failed to import fails without running the case.
    marks = [line.strip()[0] for line in out.splitlines()
             if line.strip().endswith(name) or re.search(re.escape("> " + name) + r"\s+\d+ms$", line.strip())]
    if "×" in marks:
        return "failed", out
    if "✓" in marks:
        # The case passing is not the run passing: an unhandled error or a suite-level failure
        # exits non-zero with the case still ticked, and a baseline must not accept that.
        return ("passed" if r.returncode == 0 else "unclean"), out
    return "missing", out


def build_rust():
    r = subprocess.run(
        ["cargo", "test", "-p", "cadre-provider-claude", "--lib", "--no-run"],
        cwd=CRATES, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    return r.returncode == 0, r.stdout + r.stderr


def run_rust(path):
    ok, out = build_rust()
    if not ok:
        return "no-compile", out
    try:
        r = subprocess.run(
            ["cargo", "test", "-p", "cadre-provider-claude", "--lib", path, "--", "--exact"],
            cwd=CRATES, capture_output=True, text=True, timeout=RUST_TIMEOUT,
            encoding="utf-8", errors="replace",
        )
    except subprocess.TimeoutExpired as e:
        return "timeout", str(e.stdout or "")
    out = r.stdout + r.stderr
    if f"test {path} ... FAILED" in out:
        return "failed", out
    if f"test {path} ... ok" in out:
        return ("passed" if r.returncode == 0 else "unclean"), out
    return "missing", out


def atomic_write(path, data):
    """Replace `path` whole or not at all: an interrupted write never leaves half a file."""
    tmp = path.with_name(path.name + ".sweep-tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def restore(in_flight, backup, problems):
    """Put back every file this sweep mutated, and only those, and only if they are still ours.

    A file whose bytes are no longer what the sweep wrote was changed by someone else while the test
    ran. Overwriting it would erase their edit, so it is left as found and reported, with the
    original in the backup directory.
    """
    for rel, (original, mutated) in list(in_flight.items()):
        path = ROOT / rel
        current = path.read_bytes() if path.exists() else None
        if current == original:
            pass
        elif current != mutated:
            print(f"!! {rel} changed during the run; left as found. Original: {backup / rel}", flush=True)
            problems.append(f"changed during the run, not restored: {rel}")
        else:
            atomic_write(path, original)
            if path.read_bytes() != original:
                print(f"!! RESTORE FAILED: {rel}. Original: {backup / rel}", flush=True)
                problems.append(f"restore failed: {rel}")
        del in_flight[rel]


def run(test):
    if test[0] == "node":
        return run_node(test[1], test[2])
    return run_rust(test[1])


def label(test):
    return f"{test[1]} > {test[2]}" if test[0] == "node" else test[1]


def skipped_here(test):
    return test[0] == "rust" and test[2] and os.name != "posix"


def main():
    args = sys.argv[1:]
    if "--list" in args:
        for i, (name, commit, _, test) in enumerate(MUTATIONS):
            print(f"[{i:2}] {name}  ({commit})\n       -> {label(test)}")
        return 0
    wanted = sorted({int(a) for a in args}) or list(range(len(MUTATIONS)))
    selected = [(i, MUTATIONS[i]) for i in wanted]
    problems = []
    # SIGTERM takes the same path as Ctrl-C, through every `finally` below. SIGKILL cannot be
    # caught; that is what the on-disk backup is for.
    def on_term(_signum, _frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, on_term)
    backup = pathlib.Path(tempfile.mkdtemp(prefix="claude-host-sweep-"))
    print(f"originals are copied to {backup} before each mutation", flush=True)

    # Baseline: each named test must be green on the tree as it is.
    print("baseline: every named test must pass unmutated", flush=True)
    for test in sorted({t for _, (_, _, _, t) in selected if not skipped_here(t)}):
        status, out = run(test)
        if status != "passed":
            print(f"  BASELINE {status.upper()}  {label(test)}\n{out[-2000:]}", flush=True)
            problems.append(f"baseline {status}: {label(test)}")
        else:
            print(f"  ok  {label(test)}", flush=True)
    if problems:
        print("\nthe baseline is not green; a red test would 'catch' everything, so nothing ran")
        return 1

    not_run = []
    # rel -> (original bytes, the mutated bytes this sweep wrote): what is on disk that is ours.
    in_flight = {}
    try:
        for i, (name, commit, edits, test) in selected:
            if skipped_here(test):
                print(f"[{i:2}] NOT RUN   {name}: its test is unix-only", flush=True)
                not_run.append(name)
                continue
            # Read *now*, per mutation, not once before the baseline: an edit made while the sweep
            # runs (an editor save, another session) is then the original, not something to erase.
            originals = {rel: (ROOT / rel).read_bytes() for rel, _, _ in edits}
            texts = {rel: originals[rel].decode("utf-8") for rel, _, _ in edits}
            anchored = True
            for rel, old, new in edits:
                count = texts[rel].count(old)
                if count != 1:
                    print(f"[{i:2}] ANCHOR    {name}: matched {count}x in {rel}", flush=True)
                    problems.append(f"anchor matched {count}x: {name}")
                    anchored = False
                    break
                texts[rel] = texts[rel].replace(old, new, 1)
            if not anchored:
                continue
            for rel, data in originals.items():
                dest = backup / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
            try:
                for rel, text in texts.items():
                    mutated = text.encode("utf-8")
                    in_flight[rel] = (originals[rel], mutated)
                    atomic_write(ROOT / rel, mutated)
                status, out = run(test)
            finally:
                restore(in_flight, backup, problems)
            if status == "failed":
                print(f"[{i:2}] caught    {name}  ({commit})\n            by {label(test)}", flush=True)
            else:
                # A timeout is never a catch, in either language: the budget also covers cargo's
                # build checks and its lock, so a concurrent build could "catch" a mutation whose
                # test never ran. The bounded-wait tests carry their own outer timeout and fail
                # rather than hang, so a hang here is inconclusive, not evidence.
                why = {"passed": "SURVIVED — the test stayed green; it is not a fence",
                       "unclean": "the case passed but the run exited non-zero — inconclusive",
                       "missing": "the named test did not run",
                       "no-compile": "the mutation did not compile",
                       "timeout": "timed out (a hang, a build or a cargo lock) — inconclusive, not a catch"}[status]
                print(f"[{i:2}] ESCAPED   {name}: {why}\n            {label(test)}\n{out[-1500:]}", flush=True)
                problems.append(f"{status}: {name}")
    finally:
        restore(in_flight, backup, problems)
        print("\nrestored originals", flush=True)
    if not problems:
        shutil.rmtree(backup, ignore_errors=True)

    ran = len(selected) - len(not_run)
    if not_run:
        print(f"{len(not_run)} mutation(s) not run on this platform: {', '.join(not_run)}")
    if problems:
        print(f"{len(problems)} problem(s):")
        for p in problems:
            print(f"  {p}")
        return 1
    print(f"all {ran} mutations caught")
    return 0


if __name__ == "__main__":
    sys.exit(main())
