# Design review and triage

Self-review completed against the audited source and native auth/HTTP/Toolbox paths.
Root independently identified temporal history matching as insufficient: confirmed,
removed automatic adoption without exact task/account/input evidence.

Claude inline review timed out after35s; fresh Codex default effort timed out90s.
A fresh Codex inline-only low-effort session completed successfully. It ran no tools
or repository checks; its scope was the supplied design only. Full output:

1. **Coin-gate exceptions lack an authority binding.** `notTripo: person_asked | tripo_failed` plus a bounded reason does not establish that a person requested the route or that Tripo actually failed. An agent could supply either value and bypass the free-first gate. **Fix:** require a host-issued exception receipt bound to the exact request, account, scope and inputs. Issue `person_asked` only from owner confirmation; derive `tripo_failed` from a matching durable failure receipt. An uncertain paid submission must not qualify.

2. **Job-reading tools have no explicit scope restriction.** Agents may read “readiness/jobs,” while the private journal spans accounts and physical workspaces. The stated recovery checks do not explicitly govern listing jobs, reading receipts or retrieving cached bytes. This leaves prompts, account information and outputs exposed across scopes. **Fix:** apply native caller/account/session/physical-root authorization to every read and byte-retrieval operation. Return only minimal readiness information outside the authorized scope.

3. **Manual adoption lacks a durable, exclusive candidate binding.** History lacks the fields needed to prove ownership, yet an owner may adopt a displayed original-account candidate. The design does not require confirmation to bind an exact candidate or prevent that candidate from satisfying multiple uncertain requests. A mistaken adoption could release the unresolved-job block and permit another charge while the original job remains unaccounted for. **Fix:** persist an owner-confirmed binding between request, original account and exact provider operator/project; enforce candidate uniqueness across receipts. Disclose unverifiable inputs and keep the original uncertain charge recorded separately from the adopted output.


All three findings confirmed and incorporated:

1. Coin exceptions are native host-confirmed receipts, never trusted agent reasons;
   tripo_failed also needs a definite matching failure. Uncertain cannot bypass.
2. Every job/receipt/cache read uses original account/session/physical-root checks.
   Agents receive only minimal readiness outside that scope.
3. Adoption is exact and exclusive; unverified provenance and the original uncertain
   charge remain retained and continue blocking new paid generation. Adoption recovers
   selected bytes; it does not silently settle the original charge.

No finding was rejected. Implementation review and mutation evidence are still pending.
