# Unified Toolbox execution follow-up

## Source audit and exact dependency boundary

Original executable source inspected at Gear Zero Desktop 39ae325a11776b6606d2e3cee5d38a9e4f79f5a2: `src/shared/toolbox-catalog.ts`, `src/main/core/toolbox.ts`, and `src/main/core/gear-zero/{assets,service,tools}.ts`. Original code is reference evidence only; no proprietary implementation is copied. Its app directly dispatches native ChatGPT drawing and Gear Zero tripo/model, seedance/video and elevenlabs/sound/music/voice jobs, retains request/job identities and tracks actual completion. Source files and quoted docs alone do not prove runtime generation.

Fresh GET parents: core #1635 `2436378e2f0afd95fabc67866e36875456f13094` / plugin #60 `079f09bef04f48de7b0bf686c33fbc26fdb78dd0`; native images core #1621 `d982a5f1da9644e51be2182f36a4f973e9e4e458` / plugin #48 `ce96633027318165b4d641d7426f78f99c420a73`; generation core #1640 `aff57809814bff027fa7fd3dfa03d7a4904c63f8` / plugin #65 `121c16ab0b0e0e878cc90c80fd4b878b691300e5`. All open drafts at audit time. New isolated branches; previous published trees and interactive daemon/client remain untouched.

## Architecture and behavior

Extend existing Game Design Toolbox and host bridge; no parallel account service, provider credentials, or general scripting runtime. A saved request records provider/operation and bounded structured parameters, optional checked local input and exact game/thing identity. Execution admission revalidates original physical workspace/game/input, write access, machine/tab/connection generation and current configured service. The host calls only fixed native/2D/Gear Zero service methods; frames cannot choose another plugin, credential or arbitrary method.

Native images use existing Codex subscription readiness/start/get/cancel/place, with explicit included-usage confirmation and no API fallback. Configured 2D image API uses existing readiness/estimate/create/edit/job/download contracts, preserving explicit per-run cost review. Gear Zero generation extends the existing server-capability, authoritative wallet price and durable reservation/submit/job path. Finite reviewed chat allowance remains required and uncertain submissions never replay. Supported operation selections are finite; capability/schema checks constrain parameters and input types. Account/origin/credential/session/root changes invalidate approvals and retain unresolved evidence.

Toolbox persists intent before execution and actual provider IDs afterward. Interrupted dispatch is uncertain, never queued for automatic replay. Status refresh reads only the retained provider identity. Real completion callbacks update durable execution history; manual status editing is unavailable. Results remain provider-owned until an explicit verified copy/snapshot operation; a model report or draft is never success evidence. No automatic Final/thing replacement; existing whole-file CAS import and game provenance apply.

## Validation and review plan

Fake providers and real local router/IPC tests only; never invoke production generation or account writes during development. New regressions are falsified by removing their guards, then restored. Test source admission, provider/operation mismatch, stale input/root/game, duplicate dispatch, uncertain post, cancel/restart, callbacks, result byte/hash identity and late catalogue conflicts. Exercise packaged browser workflows and inspect wide/narrow renders. Run repository suites/lints/type/build/doc checks under root resource leases and preserve failed attempts/skips. Self-review precedes independent Claude inline review; fresh Codex session fallback if unavailable. Record triage for every finding.

## Exclusions

OAuth belongs elsewhere; protected workspaces/G09 deferred. No merge, auto-merge, registry publication, paid production inference, or production account API writes. Test doubles establish contracts, not vendor quality or real charged-generation success. Each final PR describes remaining gaps honestly.
