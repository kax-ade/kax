"""Apply one mutation to a source file, by exact string replacement.

Usage: mutate.py <file> <index>   -- applies MUTATIONS[index]
       mutate.py <file> restore   -- restores from <file>.orig
"""

import io
import shutil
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
    # 4: the token goes in the URL instead of a header.
    (
        'headers.push(("authorization".to_string(), format!("Bearer {token}")));',
        'url.push_str(&format!("?key={token}"));',
    ),
    # 5: the cap is dropped, so a profile is promised more than it can store.
    (
        "if ids.len() < MAX_DISCOVERED {\n            ids.push(id.to_string());\n        }",
        "ids.push(id.to_string());",
    ),
    # 6: the safety filter on an id is dropped.
    (
        "if id.is_empty() || id.len() > MAX_ID_BYTES || id.chars().any(char::is_control) {",
        "if id.is_empty() {",
    ),
    # 7: the timeout is removed, so a hung endpoint hangs the page.
    (
        "match tokio::time::timeout(DISCOVERY_TIMEOUT, transport.send(request)).await {\n        Err(_) => return Err((DiscoveryFailure::TimedOut, redacted)),",
        "match Ok::<_, ()>(transport.send(request).await) {\n        Err(_) => return Err((DiscoveryFailure::TimedOut, redacted)),",
    ),
    # 8: an unrecognised shape becomes an empty list rather than a stated failure.
    (
        "None => return Err((DiscoveryFailure::Unrecognised, redacted)),",
        "None => (Vec::new(), 0),",
    ),
    # 9: a query-carrying base URL is spliced instead of refused.
    (
        "if rest.contains(['?', '#']) {\n        return Err(DiscoveryFailure::NotAPath);\n    }",
        "",
    ),
]


def main() -> int:
    path, which = sys.argv[1], sys.argv[2]
    if which == "restore":
        shutil.copyfile(path + ".orig", path)
        print("restored")
        return 0
    shutil.copyfile(path, path + ".orig")
    old, new = MUTATIONS[int(which)]
    text = io.open(path, encoding="utf-8", newline="").read()
    if text.count(old) != 1:
        print(f"MUTATION {which}: pattern found {text.count(old)} times, expected 1")
        return 2
    io.open(path, "w", encoding="utf-8", newline="").write(text.replace(old, new))
    print(f"applied mutation {which}")
    return 0


sys.exit(main())
