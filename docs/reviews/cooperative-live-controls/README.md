# Cooperative Live controls review

The implementer reviewed the original G18 spec before independent review.
Claude did not complete within 60 seconds; a fresh inline Codex session reviewed
the complete spec and G17 boundary context. Its specific finding is preserved
in [spec-review.txt](./spec-review.txt). This is design review only; no runtime
or implementation evidence is claimed.

1. **Save scope absent from destructive command — confirmed.** Run and schema
   identity did not establish that the namespace confirmed by the person was
   still the namespace being cleared. The spec now binds the confirmation and
   command to an expected save scope identifier and revision, rechecked before
   dispatch; the reference runtime also freezes and validates its scope. This
   does not constrain unrelated code in an untrusted game, but defines the
   supported cooperative runtime's explicit clearing behavior. A regression
   must change scope without changing the run/schema and observe refusal.

No findings were rejected. The spec remains unimplemented and G18 incomplete.
