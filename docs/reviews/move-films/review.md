# Review and triage

The implementer reviewed source/authority/process/cache/UI paths first. Claude's
inline-only review probe produced no response within 55 seconds and was stopped.
A fresh Codex CLI session reviewed the complete candidate artifacts inline,
without filesystem access or tools. Its scope is the supplied material; it did
not run tests. The [specific findings](./independent-review.md) were all confirmed:

1. A root Web entry with `public/data` needed preview overlays at that existing
   URL. Freeze now preserves a values path already inside the selected Web build;
   only data outside that build is mounted at `data/values.json`.
2. Reload/open/dispose now request native cancellation before discarding film
   controls. A five-second owner-status lease stops capture when a disconnected
   frame cannot deliver cancellation; observer reads cannot extend that lease.
3. Native cache eviction uses creation order, matching the view's insertion
   order. Refilming replaces the old native ID and decoded UI images.
4. A process namespace separates current-owned capture files from abandoned
   runs. Startup sweeps old namespaces while preserving this process's directory
   across package-router reloads. Cleanup errors refuse further capture.
5. Browser motion checks now wait for a painted 480-pixel canvas and assert
   nonempty decoded pixel diversity before recording the comparison baseline.

No findings were rejected. Four native removed-guard mutants fail specifically
for public-data overlays, expired-owner leases, FIFO/replacement, and abandoned
run cleanup. Removing view cancel hooks fails its new regression. Restored native
focused tests pass 23/23; view tests pass 9/9. The initial owner-guard and
values-CAS mutants also failed before restoration. Current full validation and
actual native browser evidence are recorded separately when complete.

Self-review additionally bound snapshots to thing/build choice, bounded list
replies, invalidated film IDs on plugin disable, and prevented refilm image leaks.
Native capture is explicitly Mac-only until other process-tree teardown is
implemented/tested. G26 remains open for cross-platform capture and further parity.

A second fresh Codex CLI session reviewed the fixes and new process/cache paths
inline. Its [follow-up](./independent-followup.md) found no newly introduced
concrete defect in the supplied artifacts. Actual native browser proof was still
pending and was explicitly excluded from that statement.
