"""Reverts each fix this crate made in response to review, one at a time, and reports which test
notices.

Kept in the crate because a test suite that passes proves nothing about whether it *would* fail.
Every fix here was for a defect that produced a hang, a lie, or silent corruption — exactly the
class of bug whose test is easiest to write wrong. Run it after touching `session.rs` or `wire.rs`:

    python mutation-sweep.py

Each mutation must be reported as caught by a named test. One is knowingly uncovered and says so in
`Inner::close_done`.

Runs a *targeted* filter per mutation so an unrelated hang cannot stall the sweep, and always
restores the originals (including on Ctrl-C or an exception).
"""
import pathlib, subprocess, re, sys

SESSION = pathlib.Path("src/session.rs")
WIRE = pathlib.Path("src/wire.rs")
BACKUPS = {p: p.read_text(encoding="utf-8") for p in (SESSION, WIRE)}

MUTATIONS = [
    ("teardown waits on the child forever",
     SESSION,
     "Some(child) => match tokio::time::timeout(inner.close_grace, child.wait()).await {",
     "Some(child) => match tokio::time::timeout(std::time::Duration::from_secs(3600), child.wait()).await {",
     "a_child_that_outlives_its_stdout"),
    ("unreadable control frames are only logged",
     SESSION,
     'match raw.get("type").and_then(Value::as_str) {',
     "match Option::<&str>::None {",
     "unreadable"),
    ("a permission nobody can hear is left pending",
     SESSION,
     "if !delivered {",
     "if false && !delivered {",
     "an_ask_nobody_can_hear"),
    ("a missing tool_use id defaults to empty",
     WIRE,
     "Some(v.get(key)?.as_str()?.to_string())",
     "Some(v.get(key).and_then(Value::as_str).unwrap_or_default().to_string())",
     "a_tool_use_block_missing_its_id"),
    ("the permission index is not a bijection",
     SESSION,
     "if let Some(previous) = self.by_tool_use.insert(tool_use_id.to_string(), request_id.to_string()) {\n            if previous != request_id {\n                if let Some(orphan) = self.by_request.remove(&previous) {\n                    superseded.push(Superseded {\n                        request_id: previous,\n                        tool_use_id: orphan,\n                        request_id_reused: false,\n                    });\n                }\n            }\n        }",
     "self.by_tool_use.insert(tool_use_id.to_string(), request_id.to_string());",
     "a_superseded_ask"),
    ("close() shares one flag with teardown",
     SESSION,
     "if self.inner.close_done.load(Ordering::SeqCst) {",
     "if self.inner.closed.load(Ordering::SeqCst) {",
     ""),
    # ---------------------------------------------------------------- second review round
    ("close() leaves the read side running",
     SESSION,
     "        self.inner.request_shutdown();\n        self.inner.close_done.store(true, Ordering::SeqCst);",
     "        self.inner.close_done.store(true, Ordering::SeqCst);",
     "close_emits_closed"),
    ("close() is idempotent by assuming rather than waiting",
     SESSION,
     "let _closing = self.inner.close_lock.lock().await;\n        if self.inner.close_done.load(Ordering::SeqCst) {",
     "if self.inner.close_done.swap(true, Ordering::SeqCst) {",
     "a_second_close_waits"),
    ("shutdown stops the reader instead of draining it",
     SESSION,
     "            match tokio::time::timeout(std::time::Duration::ZERO, lines.next_line()).await {\n                Ok(read) => read,\n                Err(_) => break,\n            }",
     "            break;",
     "close_does_not_discard"),
    ("a stdin failure only records itself",
     SESSION,
     "            // The rest — releasing control waiters, cancelling prompts, ending the child, emitting\n            // `Closed` — is teardown's job, and teardown runs when the reader stops. Waking it is\n            // the whole of this task's remaining responsibility: doing half the teardown here was\n            // what left prompts live, the child running and `Closed` never emitted.\n            inner.request_shutdown();",
     "",
     "a_stdin_failure"),
    ("an undelivered decision is assumed delivered",
     SESSION,
     "            answer: Some((request_id, tool_use_id)),",
     "            answer: None,",
     "an_undelivered_permission_answer"),
    ("an abandoned control request keeps its correlation entry",
     SESSION,
     "        let _entry = PendingControl { inner: &self.inner, request_id: &request_id };",
     "",
     "a_cancelled_control_request"),
    ("a bypassed permission gate is not reported",
     SESSION,
     "if UNGATED_PERMISSION_MODES.contains(&mode) {",
     "if false && UNGATED_PERMISSION_MODES.contains(&mode) {",
     "an_init_frame_that_reports_a_bypassed_gate"),
    # ---------------------------------------------------------------- third review round
    # The previous round's own fix, restored verbatim: an undelivered decision handed back to the
    # permission index. It reports the lost answer and evicts whatever live ask now holds either of
    # its ids, which is the failure mode a bijection makes unavoidable for anything that is not a
    # live ask.
    ("an undelivered answer is filed in the index of live asks",
     SESSION,
     "            inner\n                .undelivered_answers\n                .lock()\n                .expect(\"undelivered answers poisoned\")\n                .extend(undelivered);",
     "            let mut index = inner.permissions.lock().expect(\"permission index poisoned\");\n            for (request_id, tool_use_id) in &undelivered {\n                let _ = index.insert(request_id, tool_use_id);\n            }",
     "an_undelivered_answer_does_not_evict"),
    # The commit moved back ahead of the queue, which is what made a refused answer erase the only
    # record teardown could withdraw the prompt with.
    # Teardown stops waiting for the writer, so the report of an undelivered decision arrives after
    # the drain that was supposed to carry it.
    ("teardown races the writer's report instead of waiting for it",
     SESSION,
     "        let _ = tokio::time::timeout(inner.close_grace, done).await;",
     "        let _ = done;",
     "teardown_waits_for_the_writers_report"),
    ("a permission is committed before its answer is queued",
     SESSION,
     "        self.enqueue(OutFrame::Line {\n            line: serde_json::to_string(&frame)?,\n            answer: Some((request_id, tool_use_id)),\n        })?;",
     "        index.take(&key);\n        self.enqueue(OutFrame::Line {\n            line: serde_json::to_string(&frame)?,\n            answer: Some((request_id, tool_use_id)),\n        })?;",
     "an_answer_the_queue_refuses"),
]


def restore():
    for path, text in BACKUPS.items():
        path.write_text(text, encoding="utf-8")


uncovered = []
try:
    for name, path, old, new, test_filter in MUTATIONS:
        restore()
        text = path.read_text(encoding="utf-8")
        if old not in text:
            print(f"!! ANCHOR NOT FOUND: {name}", flush=True)
            uncovered.append(name)
            continue
        path.write_text(text.replace(old, new, 1), encoding="utf-8")
        cmd = ["cargo", "test", "-p", "cadre-claude-sdk", "--test", "session", "--test", "fixtures"]
        if test_filter:
            cmd.append(test_filter)
        try:
            proc = subprocess.run(cmd, cwd="..", capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired:
            print(f"MUTATION: {name}\n  caught by: the sweep's own 300 s timeout (test hung)", flush=True)
            continue
        out = proc.stdout + proc.stderr
        if "error[" in out or "could not compile" in out:
            print(f"!! DID NOT COMPILE: {name}", flush=True)
            uncovered.append(name)
            continue
        failed = sorted(set(re.findall(r"^test (\S+) \.\.\. FAILED", out, re.M)))
        print(f"MUTATION: {name}", flush=True)
        print("  caught by: " + (", ".join(failed) if failed else "*** NOTHING — UNCOVERED ***"), flush=True)
        if not failed:
            uncovered.append(name)
finally:
    restore()
    print("\nrestored originals", flush=True)

if uncovered:
    print("UNCOVERED MUTATIONS: " + ", ".join(uncovered))
sys.exit(0)
