# Independent design review triage

Claude inline review returned 503/no available accounts. A fresh Codex CLI session reviewed the
complete design inline (`/tmp/zero-library-spec-codex-review.txt`), without repository access.

1. Content-digest trust at Send: rejected as a different trust model. This feature asks for explicit
   trust of the whole displayed folder/repository scope, including author changes, per operation.
   It does not promise content signatures or replace normal Send/tool approvals. Clarified design.
2. Native authorization: confirmed requirement, implemented using authenticated owner role at the
   native relay boundary. File-handle/no-follow hardening is the existing FS platform limitation,
   documented explicitly; not claimed to be solved by exclusive creation.
3. Ambiguous write root: confirmed documentation gap. Exact planned creations always target the
   selected canonical game/build root, never the separate registration root. Clarified design/UI.
4. Cross-storage transaction: rejected claimed transaction requirement. A durable operation record
   is saved before writing; failures retain every partial file and path. No all-or-nothing or automatic
   resumability is promised. Web Locks coordinate host windows; kernel exclusive creation handles
   external file conflicts without replacing existing content.
5. Duplicate copied manifest ID: confirmed. Refuse a manifest ID already listed at another path
   before any writes; distinct game identities never merge silently.
6. Incomplete scan must block all adoption: rejected. UI explicitly identifies the incomplete scan
   and asks the person to trust its entire named folder scope after inspecting it themselves.
   Enumeration is a bounded preview, not a promise to inventory every executable file.
7. Trust lifetime/revocation: clarified. Trust exists only in an expiring, frame/viewer/scope-bound
   review token, consumed after the operation, and is never persisted as a reusable approval.
8. Wrong-project unsent draft: rejected against implementation. Existing draft path OR nonempty
   text refuses Open both before registration and immediately before setting the new draft.
9. Incomplete starter accepted after partial writes: confirmed. Write manifest last, retain durable
   failed path, and require all template files before opening a starter manifest. No auto-repair.
10. Parent directory replacement: existing FS check-then-use limitation, documented under item2.
    Fresh mkdir and every file creation are exclusive; this feature makes no no-follow claim.
11. VCS probes hermetic: no new hermetic claim. Uses the existing fixed detection probes and
    reports detection warnings. Does not invoke dependency/project build or hook commands.
12. Replaced listed path missing its manifest: confirmed. Refuse restoration/open when its manifest
    disappeared or changed ID; retain old library record and every file.
