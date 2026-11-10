# Tripo membership text-model slice

Baseline core 4a9bfe51447a8a4d64b78386892ccaeec54f6ff6, plugins
81f61fc1f32952caa46f2b7d06bfad64276d01f3. Audited reference:
gear-zero-desktop 39ae325a11776b6606d2e3cee5d38a9e4f79f5a2,
`src/main/core/tripo/{client,session,tasks,records,hosts,first}.ts`.

## Deliverable and limits

A separate off-by-default `cadre.tripo` native plugin connects the local macOS owner's
Tripo Studio account using emailed codes, reads profile/credits, reviews public/private
visibility and submits TEXT-MODEL work with that account's credits. No Gear Zero OAuth,
protected-workspace feature, image upload, rigging, animation, coin transfer or production
account/provider call is included. Tests use synthetic credentials and local fake servers.
No merge or publication is authorized in this wave.

## Authority and custody

All account changes require a local owner UI context, not a relay or agent. Tripo's
unofficial Studio API, email/session handling, and separate credit balance are disclosed
before requesting a code. Store the session only in macOS Keychain through the existing
locked security-framework dependency; fail explicitly on unsupported hosts or locked
Keychain rather than writing a plaintext session. JWTs stay in memory. Account identity
comes from `/sessions/whoami` identity id, not a caller's email. Login/logout/plugin
lifecycle epochs fence late profile/token/HTTP results. Logout forgets locally even if
remote revocation fails. Disable blocks work and clears ephemeral reviews, retaining
recoverable job receipts and Keychain session until explicit logout.

`StudioAuthorizer`, native session cwd, owner role, plugin generation and physical
workspace/game custody are checked at review and again immediately before each charge.
Agents may read readiness/jobs and execute only an unexpired owner-reviewed request;
they cannot mint reviews or confirm account/privacy/spending. A review binds connection,
instance, session, canonical root, physical directory identity, account, prompt, faces,
privacy and provider revision, expires after 90 seconds and admits at most one job.
Every job list/get/recovery/cache read is restricted to the current native account, session
and physical root; machine readiness exposes no job/account details to agents.
A writable chat and explicit per-job owner confirmation are required for first admission.
Toolbox retains its existing host-owned immutable source/custody and dispatch receipts.

## HTTP and account policy

Auth origin is `https://auth.tripo3d.ai`; API is
`https://api.tripo3d.ai/v2/studio`; honest Cadre user agent and Studio Origin.
JSON is bounded at 4 MiB with a complete 60-second deadline, no redirects or auth retries.
Email-code Kratos endpoints and `tokenize_as=default_jwt` match the audited reference.
Refresh JWT five minutes early under one auth mutex. Provider error codes are mapped to
bounded fixed messages; secrets and server bodies never enter diagnostics.

Account review reads `/user/profile/payment`. Basic plan outputs are public, paying
plans follow owner keep-private, unknown plans default private. Final visibility can
become stricter than review; a new public policy requires a fresh explicit public review.
Current credits are displayed as account credits, never coins or a guaranteed price;
unknown balance is stated honestly. Known zero balance refuses a new paid submit.

## Durable once-only jobs

Use one private, atomically flushed journal under native state with an exclusive process
lock and strict schema/size/version checks; corruption fails closed. UUID request ids are
bound to canonical/native session+physical root, account, immutable reviewed inputs and
plugin lifetime. At most 256 retained jobs and one unresolved generation per account.
Before send, persist `sending`, timestamp and account newest-work snapshot (read-only
`/assets/v2?size=20&offset=0&asset_type=mine`). Send generation exactly once using
`v3.1-20260211`, texture=true, bounded prompt (1000 characters), faces 1000..100000
(default 5000) and reviewed visibility. Never retry a sending/uncertain receipt on restart.

A valid result records operator/project. Lost/malformed/5xx submit stays uncertain; read
newest work and identify candidates begun since send (10-second clock slack). Time
and uniqueness alone never establish ownership: automatic adoption additionally requires
exact provider task/account identity, prompt, faces, texture, version and visibility.
The reference history omits these fields, so keep uncertain and require explicit owner
review/adoption of a displayed original-account candidate. Missing/ambiguous history
remains uncertain and blocks new dispatch; never silently pick the first candidate.
Owner-reviewed adoption binds one exact candidate operator/project exclusively in the
durable journal, with unverified-input disclosure. It can recover those selected bytes,
but retains the original ambiguous charge and its new-dispatch block until proven
resolved; adoption alone never frees spending authority.
Definite provider refusal records failure. Progress reads use escaped operator ids;
provider terminal statuses become failed. Owner/account/scope checks apply on recovery.
No automatic cancellation or inferred refund exists.

Export admission is also journaled before POST and never blindly replayed. Cache hit URL
or export operator is retained. Membership-required export falls back to the original
operator's free download. Interrupted export remains recoverable from original output
without repeating a paid generation or ambiguous export. Ambiguous export charges remain separately visible and block generation even after original retrieval. Cache-hit download loss requires an explicit original choice, with no silent substitution. Download links are refreshed
through download_with_name. Each HTTPS redirect (maximum three) must remain credentialless
on tripo3d.ai/tripo3d.com or subdomains, port443; no Authorization reaches CDN. Bound GLB
at32MiB/5min, validate self-contained GLB before caching native result. Read cached bytes in
24576-byte chunks with total+SHA256 so the host can reuse existing explicit Toolbox copy
and immutable snapshot/import flow. No server url/path supplied by a frame is fetched.
Exports which cannot be made safe/plain are retained with actionable download errors,
never discarded or interpreted as generation failure. The first slice preserves original
GLB; geometry ground/decompression conversion is a following compatibility enhancement.

## Actual dispatch and free-first gate

Toolbox adds Tripo own credits for `tripo.text`; default per-request model route prefers a
ready enabled/signed-in own account. Existing explicit other routes remain. Before a
coin-funded text-model submit, native daemon checks Tripo readiness; if ready it requires
recorded `notTripo: person_asked | tripo_failed` with bounded reason. An agent-supplied
string cannot authorize this: require a native host-confirmed receipt binding the exact
coin request/input digest, Gear Zero account, original Tripo account, owner connection,
session and physical scope. person_asked requires owner confirmation; tripo_failed also
requires a matching definite durable Tripo failure (uncertain never qualifies). No automatic coin
fallback. Server coin custody/allowances stay unchanged. Gate both Toolbox and actual
model-tool generation.submit, not only labels. Unsupported own-provider operations are
not falsely blocked. New native plugin tools expose readiness, known jobs and execution
of owner-reviewed text-model requests.

## Verification and review

Self-review and fresh independent inline artifact review precede substantial code. Fake
HTTP auth/API/CDN integration proves code flow, profile, headers, one submit, progress,
export fallback and byte retrieval. Tests cover late auth/logout, role/agent refusals,
account/scope/privacy drift, restart sending/uncertain, history ambiguity, duplicate ids,
concurrency, corrupt journal, interrupted export and foreign/redirect CDN. Falsify key
once-only, account/custody and coin-gate regressions by mutation then restore.
Host tests verify saved request route/review/receipts/copy and coin exception. Browser
scenarios render account/public warning/progress and Toolbox provider choice; inspect
screenshots. Root grants Cargo, broad client/browser and Postgres leases. Reuse dependency
overlays; run repo floors against final exact source and immutable native CLI, record
limits honestly, open separate stacked draft plugin/core PRs after independent review.
