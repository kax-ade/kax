# G06 account controls and quota follow-up

Acceptance: protected per-provider account profiles, switch only future sessions, usage/reset display and explicit alternate-account choice. Coding-provider logins are separate from relay identities (#203). Builds on the native account prerequisite in commit72ddd2d7.

## Owner authority

Add owner-only, correlated machine.providerAccounts read/create/select/retire/quota commands and a dedicated result. Both reads and mutations require the machine owner: local socket grants this, relay uses its authenticated caller and the existing machine role resolver. No private account list or quota enters shared machine.providers results, daemon broadcasts, machine roster, session summaries, bindings or transcript events. Refusals answer the requesting connection without leaking the account snapshot. Quota queries do not start a provider session or use credentials directly.

For ordinary managed launches, carry a separate native-account permit computed from ctx.local or verified relay machine owner. Preserve it through new spawn, fork, awaken, rebind and enhancement owner routing, independently of owner_local. Do not mark relay calls local or grant plugin/computer-use tools. Relay collaborators/observers and direct internal contexts cannot acquire this permit. Existing shared live sessions keep existing input rules; restarting a managed session requires the owner permit. Existing/native source pins still decide the actual account, including after a default change or retirement. Retiring a selected account clears that selection; selecting a retired/interrupted account and using it for a new unpinned launch remain refused by the prerequisite store.

Prompt enhancement accepts a separate native permit from local/relay hosts, mints its own custody id, and cleans its scratch transcript from the pinned home. Collaborators may keep ambient enhancement privileges but cannot spend managed-account authority. Account selection never triggers a retry or an enhancement automatically.

## Data and quota

Public account metadata: UUID, vendor, display name, selected, retired, sealed and interrupted-login status. Keep credential paths, login generations and all credentials off the wire. Store separate bounded optional quota measurements by account under the existing protected account tree and lock. Existing schema1 indexes stay readable; quota absence means never measured.

The bridge records only native read_quota results for the immutable managed account attached to that live session. Measurements retain the provider's measuredAt, windows, percentages and reset timestamps; they are not cost/token estimates and are never derived from auth files. An unavailable response is recorded honestly, and a failed refresh does not silently replace an earlier valid reading with empty data. Reject malformed/unbounded measurements before persistence; older results cannot overwrite newer ones.

An owner quota refresh finds a currently running CADRE session whose immutable pin matches the selected account id, calls its native quota RPC and checks the same agent is still current. If none exists or the vendor lacks quota RPC, return a clear unavailable reason. Do not spawn a paid turn, read credentials, or fall back to another account. A stale cached reading remains visible and labelled; refreshing the list alone performs no native operation.

## GUI

Add a distinct Coding-provider accounts group to Claude/Codex Providers pages. Fetch its dedicated snapshot; render an owner-only notice when refused without damaging the existing public provider page. Offer labelled create, refresh, explicit Use for future chats, ambient/default CLI choice and retire actions. Retirement text explains retained credentials and history. Interrupted login and first-use seal are visible. Vendor login remains an explicit local CLI command on the named machine; no daemon OAuth or invisible interactive login. Explain the configured state directory must match the daemon when nondefault.

Account rows show selected state, measured time, quota windows and resets. Mark measurements older than five minutes stale and provider unavailable honestly; do not promise a future reset replenishes quota until measured again. Selecting an alternate account is an explicit action and affects future new CLI-auth chats only. A quota exhaustion has no automatic switch or retry. A machine/vendor change clears stale snapshots and ignores late answers. Disable duplicate in-flight actions; render remote errors beside these controls. Use one generation counter across reads and mutations, invalidating older reads when a mutation begins so a delayed pre-mutation read cannot restore obsolete selection state. Internationalize labels in the maintained English/Chinese catalogs.

## Verification

Falsify authorization tests: verified relay owner can start managed account with owner_local false; collaborators and forged request userIds cannot; direct internal contexts cannot. Rebind/awaken/fork remain pinned and preserve native permit independently of tool permission. Dedicated results are correlated and never broadcast to other viewers. Store regression covers per-account measurement separation, reset/staleness, malformed/old readings and legacy quota absence. Native quota refresh uses a matching live session only and never launches another. Enhancement owner permit and cleanup use the pinned home.

GUI unit/browser tests create two synthetic accounts, display measured/stale/unavailable windows and reset, explicitly select the alternate and verify the existing session retains its original account. Owner refusal, late-machine responses and overlapping read/mutation responses have regression coverage. Synthetic real-daemon tests also prove a subsequent new CLI-auth session uses B, ambient selection restores ambient launches, and retirement clears future selection without moving existing pins. View screenshot PNGs of the rendered account group. Run local suites/lints, self-review, independent other-harness review (fresh Codex fallback if Claude unavailable), triage every finding, then open a separate reviewed stacked PR without merging. No real credential/config reads, logins, inference or interactive-pair changes during implementation.

## Independent spec review

Claude CLI returned HTTP503; a fresh Codex session reviewed the inline artifact. Three P2 findings were triaged: retirement eligibility was a missing explicit reference to already enforced prerequisite behavior and is now specified; stale same-machine reads across mutations were confirmed and require a shared generation counter/test; future-session tests were insufficiently explicit and now require subsequent B, ambient, and retirement launches. No finding was silently dropped.
