"""Apply each mutation in turn to a source file, run a cargo test filter, report killed/survived.

Usage: run_mutations.py <file> <cargo-test-args...>
"""

import io
import shutil
import subprocess
import sys

MUTATIONS = [
    # 0: the URL rule stops distinguishing a bare host from one with a path.
    (
        'Ok(if has_path { format!("{base}/models") } else { format!("{base}/v1/models") })',
        'Ok(format!("{base}/v1/models"))',
    ),
    # 1: 401 folds into the generic status failure -- "wrong auth" becomes "it answered 4xx".
    (
        "status @ (401 | 403) => Some(DiscoveryFailure::Unauthorized { status }),",
        "",
    ),
    # 2: the endpoint reaching a message is no longer redacted.
    (
        "let redacted = cadre_protocol::binding::redact_endpoint(&url).into_owned();",
        "let redacted = url.clone();",
    ),
    # 3: an unparseable body becomes an empty answer instead of a stated failure.
    (
        "return Err((DiscoveryFailure::NotJson, redacted));",
        "return Ok(Discovered { endpoint: redacted, ids: Vec::new(), reported: 0 });",
    ),
    # 4: the cap is dropped, so a profile is promised more than it can store.
    (
        "if ids.len() < MAX_DISCOVERED {\n            ids.push(id.to_string());\n        }",
        "ids.push(id.to_string());",
    ),
    # 5: the safety filter on an id is dropped.
    (
        "if id.is_empty() || id.len() > MAX_ID_BYTES || id.chars().any(char::is_control) {",
        "if id.is_empty() {",
    ),
    # 6: the timeout is removed, so a hung endpoint hangs the page.
    (
        "match tokio::time::timeout(DISCOVERY_TIMEOUT, transport.send(request)).await {\n        Err(_) => return Err((DiscoveryFailure::TimedOut, redacted)),",
        "match Ok::<_, tokio::time::error::Elapsed>(transport.send(request).await) {\n        Err(_) => return Err((DiscoveryFailure::TimedOut, redacted)),",
    ),
    # 7: an unrecognised shape becomes an empty list rather than a stated failure.
    (
        "None => return Err((DiscoveryFailure::Unrecognised, redacted)),",
        "None => (Vec::new(), 0),",
    ),
    # 8: a query-carrying base URL is spliced instead of refused.
    (
        "if rest.contains(['?', '#']) {\n        return Err(DiscoveryFailure::NotAPath);\n    }",
        "",
    ),
    # 9: the trim on a token is dropped, so a pasted token with whitespace is sent verbatim.
    (
        'headers.push(("authorization".to_string(), format!("Bearer {token}")));',
        'headers.push(("x-api-key".to_string(), token.to_string()));',
    ),
]


def run(args):
    out = subprocess.run(
        ["cargo", "test", *args],
        cwd="crates",
        capture_output=True,
        text=True,
    )
    return out.stdout + out.stderr


def main() -> int:
    path, cargo_args = sys.argv[1], sys.argv[2:]
    shutil.copyfile(path, path + ".orig")
    original = io.open(path, encoding="utf-8", newline="").read()
    try:
        for i, (old, new) in enumerate(MUTATIONS):
            if original.count(old) != 1:
                print(f"M{i}: PATTERN MISS ({original.count(old)} occurrences)")
                continue
            io.open(path, "w", encoding="utf-8", newline="").write(original.replace(old, new))
            text = run(cargo_args)
            if "error: could not compile" in text or "error[E" in text:
                print(f"M{i}: killed by the compiler")
            elif "test result: ok" in text:
                print(f"M{i}: *** SURVIVED ***")
            else:
                failed = [
                    line.strip()
                    for line in text.splitlines()
                    if line.strip().startswith("discovery::tests::")
                    and "..." not in line
                ]
                print(f"M{i}: killed by {sorted(set(failed))}")
    finally:
        shutil.copyfile(path + ".orig", path)
        print("restored")
    return 0


sys.exit(main())
