"""Reverts each fix this crate made in response to review, one at a time, and reports which test
notices.

Kept in the crate because a test suite that passes proves nothing about whether it *would* fail.
Every fix here was for a defect that produced a hang, a lie, or silent corruption — exactly the
class of bug whose test is easiest to write wrong. Run it after touching `session.rs` or `wire.rs`:

    python mutation-sweep.py

Each mutation must be reported as caught by a named test. One is knowingly uncovered and says so in
`Inner::close_started`.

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
     "if let Some(previous) = self.by_tool_use.insert(tool_use_id.to_string(), request_id.to_string()) {\n            if previous != request_id {\n                self.by_request.remove(&previous);\n            }\n        }",
     "self.by_tool_use.insert(tool_use_id.to_string(), request_id.to_string());",
     "a_duplicated_tool_use_id"),
    ("close() shares one flag with teardown",
     SESSION,
     "if self.inner.close_started.swap(true, Ordering::SeqCst) {",
     "if self.inner.closed.swap(true, Ordering::SeqCst) {",
     ""),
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
