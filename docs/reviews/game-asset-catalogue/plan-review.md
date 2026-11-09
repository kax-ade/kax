# G22 plan review and triage

The implementer reviewed the original plan. Claude's runner was unavailable in the preceding G13
work, so this pass used a fresh Codex CLI context with the whole plan inline, no tool/file access.
The review is limited to that supplied text. The 13 findings were checked against the source;
concrete limits and boundaries were added to the plan before any commit.

| Finding | Triage and evidence |
| --- | --- |
| 1. TOCTOU | Accepted descriptor/no-follow reads, immediate fingerprint checks, atomic/exclusive publication; inherited DesignStore provides these. Rejected the P0 implication of a portable hostile-owner sandbox requirement: component-swap/final-check races remain explicitly documented, with no stronger claim. |
| 2. Paths | Accepted explicit shared confinement for all paths, literal URI semantics, native case/Unicode behavior. Relative validators plus DesignStore root/component checks refuse escapes/links; import names and retained receipt paths have stricter allowlists. |
| 3. Identity | Accepted workspace/game-root/current manifest ID for snapshots/receipts/drafts, daemon authority on every call, and host connection/viewer/session/workspace rechecks after async work. |
| 4. Crash consistency | Accepted atomic file replacement and explicit partial-state retention. Rejected automatic recovery of arbitrary unknown parts: these are intentionally retained for outside inspection, never deleted recursively. |
| 5. Import quota/collision | Accepted 4 MiB/file, two staged imports, ordered 24 KiB chunks, hash-prefixed exclusive publish and collision refusal. Tests cover quota/order/collision/cancel. |
| 6. Data ambiguity | Accepted mandatory bounded IDs, duplicate JSON/IDs/path refusal and conflicting state/file declarations. Existing safe JSON parser preserves supported unknown fields and refuses unsafe numbers. |
| 7. State completeness | Accepted explicit missing when unbound, placeholder precedence, availability independent of Final, malformed source warnings/read-only behavior. |
| 8. Baseline | Accepted SHA-256, current game ID/CAS, fd-change checks, explicit replacement and documented deleted-path handling. |
| 9. Scan bounds | Accepted concrete count/depth/byte limits and partial evidence rules. Synchronous bounded reads do not claim cancellation; result warnings disclose incomplete scans. |
| 10. Composer data | Accepted bounded quoted JSON, trusted service reconstruction, exact scope revalidation, pending append/size bound and immediate pending duplicate guard. It remains visible unsent project content and is never executed or automatically sent. |
| 11. Trash receipts | Accepted explicit receipt/hash/size/actual byte quota and occupied/tampered refusal. Rejected a cryptographic signature against an OS owner who controls both payload and signing process; no such trust boundary is claimed. |
| 12. Lock | Accepted existing immediate lock refusal, token/host/PID owner checks, verified-dead recovery and no nested acquisition. Lock is cooperative; CAS remains mandatory. |
| 13. Failure tests | Accepted real-file cases for source identity/duplicate/shape/paths, import quotas/order/collision/tampering and trash conflicts, plus actual framed IPC and host stale/cancel/role/scope tests. Inherited Game Design lock/fd/CAS tests run with the package. Native workspace/lint checks remain required in the coordinator slot despite no Rust production changes. |
