# Automatic spending review triage

Scope: a separate, Settings-only explicit local owner opt-in to unlimited Gear Zero generation spending. The feature starts off, binds account/environment/current credential, intentionally overrides finite/message funding while enabled, and retains real balance, account holds, tool approvals and native custody. OAuth and protected workspaces are excluded. Generation/billing checks use fake servers only.

Self-review corrected the initial reuse of finite-allowance dialog wording, added a dedicated complete bounded unlimited financial review/button, and fenced disconnected Settings calls after wallet reads. It also found Toolbox's unconditional finite-remainder check and missing original funding retention, and added expected-funding admission checks plus durable funding descriptors. The configured environment can be selected explicitly before review.

## Independent source review

Claude was attempted with the artifact inline, no tools and no session persistence. It did not produce a response within 35 seconds and was terminated. A fresh Codex CLI session reviewed the pasted source/diff with no tools. This is a source-only review, not proof of callers or tests outside the supplied material.

1. **Confirmed P2: legacy Toolbox receipts without funding would follow current automatic funding.** New receipts now retain exact native funding descriptors. Legacy receipts use their deterministic original request ID to resolve their original purse natively, bounded to the same account/server/native session/root/build. The marker is read-only and cannot select submit authority. Unit/runtime regressions cover retained and legacy reads, original finite funding after enable, and foreign-scope refusal.
2. **Confirmed P2: changing automatic funding hides prior requests in the generation panel.** Native allowance replies now include bounded cross-purse request history for the same exact native scope/account; each row carries its original automatic/message/finite descriptor. The production plugin reads jobs with that row's descriptor. A browser regression uses the real plugin iframe, disables automatic funding and reconciles its retained original refund. Unrelated scope history is refused.
3. **Confirmed P3: unsupported desktop platforms advertise unusable controls.** Local owner status returns `supported: false` on unsupported daemons; the host displays the macOS limitation without spending actions. Enabling/disabling remains refused there. UI coverage verifies no confirmation or enable action is offered.

All three findings were accepted after checking the source. Native focused and full workspace verification now pass; all five new browser cases pass against the production iframe. The focused UI suite and typecheck/lint pass. A follow-up review confirmed two further defects, addressed below. No findings were silently dropped.

## Deliberate falsification

Replacing the complete unlimited review renderer with the generic truncated preview made its long-disclosure regression fail. Restoring the implementation passed all 46 cases in that run. Later review repairs expand the focused suite to 48 cases. A first attempt to render the React 18 plugin component inside the React 19 host's unit harness failed at the version boundary; that unsuitable test was removed in favor of the actual iframe browser regression, and its failed log was retained. Removing the native policy revision guard, prerequisite automatic selection and eight-row history bound each made its targeted regression fail. Restoring them passed the focused groups and the full workspace (5,596 passed / 53 ignored). Removing the plugin’s original funding descriptor made the real iframe refund regression fail; source and frame were restored, then all five focused browser cases passed again.

## Follow-up review

4. **Confirmed P1: unpaginated cross-purse history can exceed the 64 KiB plugin bridge ceiling at journal capacity.** History is now eight rows per page with native offset/total/next metadata, and the compatibility current-purse request list is independently bounded to eight rows in allowance/submit/job replies. The production panel provides newer/older request controls; the model read schema accepts bounded page offsets. A native regression fills all 512 journal records and checks several pages and original-job response byte bounds.
5. **Confirmed P2: automatic funding excludes prerequisite capability/operation reads while message funding is paused.** Both prerequisite read methods now use the same captured automatic decision as allowance/submit/job. Native SDK zero-message coverage now quotes capabilities and operations before submitting under the Settings decision.

Both follow-up findings were accepted after source checks. No finding was discarded. A third fresh Codex source-only review examined the pagination, response bounds, prerequisite selection and corresponding test excerpts and reported no visible defects. Native focused and full workspace verification now pass. All five new browser cases pass, full Chromium passed 1,198 cases (five skips), and isolated timing passed at 10.6 ms per title frame. The reviewer did not run the suites.

## Final evidence/test review

A fresh Codex source-only session reviewed the evidence/test follow-up after self-review. **Confirmed P2:** the settled cancellation check counted one dialog without identifying it, so a surviving review could theoretically satisfy it while Settings was inaccessible. The final test explicitly checks the financial review is absent, the dialog containing the Settings controls is visible and exactly one dialog remains. All five focused cases passed after that change.

**Rejected P3 as missing reviewer context, not an unsupported result:** the supplied excerpt omitted production build, native JavaScript and binary/source-hash output. The retained build results show all three parts exit 0; native JavaScript reports 11 passed; the CLI identity/SHA256 manifest and a fresh comparison verify all 609 native source hashes. Those checks were completed and the claims remain bounded to those outputs. The reviewer had no filesystem access and did not inspect these omitted logs. No finding was silently dropped.

A final fresh Codex source-only repair review received the strengthened test, complete notes and the previously omitted build/helper/hash outputs. It reported no visible defects, accepted the cancellation repair and found the stated validation claims supported by those supplied outputs. It did not independently run tests or authenticate logs.
