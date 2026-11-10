# Static web preview prerequisite review

Scope: an unregistered macOS Rust capture/HTTP substrate for G17 in
[#1580](https://github.com/Gear-for-games/gear-cadre/issues/1580).
No user command, plugin, browser sandbox, native surface or build execution is
provided. Integration preconditions and remaining work are in
[the substrate documentation](../../web-preview-substrate.md).

The implementer reviewed the design and implementation before independent
review. Claude timed out; fresh Codex sessions reviewed the complete inline
artifacts. These reviews could inspect only the supplied text and ran no tests.

All findings were accepted and fixed:

- Bound the whole HTTP request, not each read; avoid blocking FIFO opens;
  include Godot-compatible cross-origin isolation headers (design pass).
- Support encoded `#` names and the supported depth boundary, ignore unknown
  HTTP range units and remove an expiry-test false positive
  ([code review](final.txt)).
- Remove the authorized-root pathname reopen race
  ([follow-up](followup-final.txt)). Canonicalization alone still permits an
  ordinary directory replacement ([second follow-up](rootfix-final.txt)).
  Capture now requires the exact already-authorized directory handle; root
  symlink and ordinary-directory replacement tests preserve authorized bytes.
  [Final handle review](handle-final.txt) found no concrete visible defect.

Initial execution caught a compile incompatibility in hash formatting, fixed
using the existing byte-to-hex idiom. The supported-depth test then caught a
real recursive stack overflow: the 64 KiB read buffer moved to the heap.
The next focused run passed all 24 cases.

Eight independent mutations each produced an actual assertion failure, then
source was restored: source no-follow, FIFO nonblocking open, aggregate byte
cap, content revision hashing, exact Host, automatic lease expiry,
cross-origin isolation header, and supported depth boundary. The final green
workspace verification below ran after all eight mutations were restored.
The final full-artifact review retry timed out in Claude (60 seconds) and
fresh Codex (240 seconds). A smaller fresh Codex review of the runtime fixes,
complete capture implementation/tests and integration limits completed with
[no visible defect](runtime-final.txt). This does not extend the earlier review
beyond the supplied artifacts.

Final Rust workspace verification with the real Go relay: **5,219 passed,
50 ignored**, including all 24 preview cases after source restoration.
Workspace and Tauri formatting plus all-target/all-feature Clippy passed with
warnings denied. The desktop build warned that its unbuilt packaging sidecar is
empty; this prerequisite does not claim a packaged-desktop certification.
No review finding was silently discarded.

Full client verification against this branch’s fresh CLI: **8,117 passed,
32 skipped** across 556 passing files (four workers). Notices, doc links,
workspace typechecks, TS/Go lint and the full Go suite against Postgres passed.
Broad transport runs hit identity/WebRTC timing failures; both affected files
passed together with one worker (25 cases); 387 other broad-run cases passed,
with 11 existing skips. Web tests passed (160 cases). External S3, live vendor
inference and packaged native runtime certification were not exercised.
